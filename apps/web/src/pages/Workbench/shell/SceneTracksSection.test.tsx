import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SceneTracksSection } from "./SceneTracksSection";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";

function makeSnapshot(overrides: Partial<SceneTimelineSnapshot> = {}): SceneTimelineSnapshot {
  return {
    sceneId: "scene-1",
    sceneName: "scene-0061",
    currentFrame: 2,
    sceneStart: 0,
    sceneEnd: 9,
    frameCount: 10,
    frames: [],
    tracks: [
      {
        track_id: "trk-a",
        class_name: "car",
        spans: [{ start_frame: 0, end_frame: 5 }],
        keyframes: [0, 5],
      },
      {
        track_id: "trk-b",
        class_name: "pedestrian",
        spans: [{ start_frame: 6, end_frame: 8 }],
        keyframes: [],
      },
    ],
    seekToFrame: vi.fn(),
    selectTrack: vi.fn(),
    ...overrides,
  };
}

describe("SceneTracksSection", () => {
  it("filters tracks by all vs current frame and routes row clicks + 3D quick actions", () => {
    const selectTrack = vi.fn();
    const onOpenTrackOps = vi.fn();
    const onPlayObjectLoop = vi.fn();
    const snapshot = makeSnapshot({ selectTrack });
    const trackNumbers = new Map([
      ["trk-a", 1],
      ["trk-b", 2],
    ]);

    const { rerender } = render(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId="trk-a"
        frameFilter="all"
        onOpenTrackOps={onOpenTrackOps}
        onPlayObjectLoop={onPlayObjectLoop}
      />,
    );

    expect(screen.getAllByTestId("scene-track-row")).toHaveLength(2);
    expect(screen.getByText("#1")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();

    fireEvent.click(screen.getAllByTestId("scene-track-row")[1]);
    expect(selectTrack).toHaveBeenCalledWith("trk-b");

    fireEvent.click(screen.getAllByRole("button", { name: "轨迹操作" })[0]);
    expect(onOpenTrackOps).toHaveBeenCalledWith("trk-a");

    fireEvent.click(screen.getAllByRole("button", { name: "循环播放该目标" })[0]);
    expect(onPlayObjectLoop).toHaveBeenCalledWith("trk-a");

    rerender(
      <SceneTracksSection
        snapshot={snapshot}
        trackNumbers={trackNumbers}
        selectedTrackId="trk-a"
        frameFilter="current"
        onOpenTrackOps={onOpenTrackOps}
        onPlayObjectLoop={onPlayObjectLoop}
      />,
    );

    expect(screen.getAllByTestId("scene-track-row")).toHaveLength(1);
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });
});
