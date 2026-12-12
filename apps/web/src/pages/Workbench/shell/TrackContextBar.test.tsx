import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { resolveSceneTrackJumpTargets } from "../playback/sceneTrackContext";
import { TrackContextBar } from "./TrackContextBar";

describe("resolveSceneTrackJumpTargets", () => {
  it("uses keyframes when present on the scene track", () => {
    const result = resolveSceneTrackJumpTargets(
      {
        track_id: "trk-1",
        class_name: "car",
        spans: [{ start_frame: 0, end_frame: 10 }],
        keyframes: [0, 5, 10],
      },
      5,
    );
    expect(result).toEqual({ previousFrame: 0, nextFrame: 10, usesKeyframes: true });
  });

  it("falls back to span frames when a track has no keyframes (Image Scene)", () => {
    const result = resolveSceneTrackJumpTargets(
      {
        track_id: "trk-2",
        class_name: "pedestrian",
        spans: [
          { start_frame: 2, end_frame: 4 },
          { start_frame: 8, end_frame: 9 },
        ],
        keyframes: [],
      },
      4,
    );
    expect(result).toEqual({ previousFrame: 3, nextFrame: 8, usesKeyframes: false });
  });
});

describe("TrackContextBar", () => {
  it("renders frame label, track chip, jump buttons, and inline actions", () => {
    const onJump = vi.fn();
    const onPropagate = vi.fn();
    render(
      <TrackContextBar
        testId="image-scene-track-context-bar"
        frameLabel="场景帧 F4/10"
        track={{
          numberLabel: "#2",
          className: "car",
          shortId: "trk2",
          color: "#22c55e",
          stateLabel: "跨帧轨迹",
          stateTone: "info",
        }}
        previousTarget={{ label: "上一轨迹帧", frame: 3, onJump }}
        nextTarget={{ label: "下一轨迹帧", frame: null, onJump }}
        actions={[
          {
            id: "propagate-next",
            label: "延续到下帧",
            shortcut: "Shift+→",
            onClick: onPropagate,
          },
        ]}
      />,
    );

    expect(screen.getByText("场景帧 F4/10")).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();
    expect(screen.getByText("跨帧轨迹")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "上一轨迹帧" }));
    expect(onJump).toHaveBeenCalledWith(3);
    expect(screen.getByRole("button", { name: "下一轨迹帧" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "延续到下帧" }));
    expect(onPropagate).toHaveBeenCalledTimes(1);
  });
});
