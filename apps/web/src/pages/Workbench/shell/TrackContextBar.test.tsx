import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { resolveSceneTrackJumpTargets } from "../playback/sceneTrackContext";
import { VideoTrackContextBanners, VideoTrackContextBar } from "../stage/VideoTrackContextBar";
import { TrackContextBar } from "./TrackContextBar";
import { ViewportDisplayHeader } from "./ViewportDisplayHeader";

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

  it("renders camera 2D track modality badge and sticky track detach button", () => {
    const onDetach = vi.fn();
    render(
      <TrackContextBar
        testId="camera-2d-track-context-bar"
        frameLabel="场景帧 F3/10"
        track={{
          numberLabel: "#4",
          className: "pedestrian",
          color: "#0ea5e9",
          trackBadge: {
            label: "前视 2D 轨迹",
            tone: "info",
            testId: "camera-2d-track-modality-badge",
          },
          stateLabel: "粘轨迹",
          stateTone: "info",
          stateTestId: "camera-2d-sticky-state",
        }}
        actions={[
          {
            id: "detach-sticky",
            label: "脱离轨迹",
            shortcut: "Esc",
            onClick: onDetach,
          },
        ]}
      />,
    );

    expect(screen.getByTestId("camera-2d-track-modality-badge")).toHaveTextContent("前视 2D 轨迹");
    expect(screen.getByTestId("camera-2d-sticky-state")).toHaveTextContent("粘轨迹");
    fireEvent.click(screen.getByRole("button", { name: "脱离轨迹" }));
    expect(onDetach).toHaveBeenCalledTimes(1);
  });

  it("embeds inline VideoTrackContextBar inside ViewportDisplayHeader with dropdown actions", async () => {
    const onSeekFrame = vi.fn();
    const onAddKeyframe = vi.fn();
    render(
      <>
        <ViewportDisplayHeader
          surface="video"
          renderControl={() => null}
          contextSlot={
            <VideoTrackContextBar
              inline
              frameIndex={5}
              track={{
                numberLabel: "#3",
                className: "car",
                shortId: "trk-3",
                color: "#22c55e",
                locked: false,
                hidden: false,
                readOnly: false,
              }}
              context={{
                state: "interpolated",
                source: "manual",
                sourceFrame: null,
                occluded: false,
                previousFrame: 0,
                nextFrame: 10,
              }}
              onSeekFrame={onSeekFrame}
              actions={[
                {
                  id: "insert-keyframe",
                  label: "补关键帧",
                  shortcut: "K",
                  onClick: onAddKeyframe,
                },
              ]}
            />
          }
        />
        <VideoTrackContextBanners hasTrack stickyHint={null} trackerReview={null} />
      </>,
    );

    const header = screen.getByTestId("viewport-display-header-video");
    const trackBar = screen.getByTestId("video-track-context-bar");
    expect(header).toContainElement(trackBar);
    expect(screen.queryByTestId("video-track-context-banners")).toBeNull();
    expect(screen.getByTestId("video-track-context-frame")).toHaveTextContent("源帧 F5");
    expect(screen.getByTestId("video-track-context-state")).toHaveTextContent("插值帧");

    fireEvent.click(screen.getByTestId("video-track-context-bar-actions-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /下一关键帧 F10/ }));
    expect(onSeekFrame).toHaveBeenCalledWith(10);

    fireEvent.click(screen.getByTestId("video-track-context-bar-actions-trigger"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /补关键帧/ }));
    expect(onAddKeyframe).toHaveBeenCalledTimes(1);
  });

  it("renders a disabled permanent track actions trigger in inline VideoTrackContextBar when unselected", () => {
    render(
      <ViewportDisplayHeader
        surface="video"
        renderControl={() => null}
        contextSlot={
          <VideoTrackContextBar
            inline
            frameIndex={2}
            track={null}
            context={null}
            onSeekFrame={vi.fn()}
          />
        }
      />,
    );

    expect(screen.getByTestId("video-track-context-frame")).toHaveTextContent("源帧 F2");
    const trigger = screen.getByTestId("video-track-context-bar-actions-trigger");
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveTextContent("轨迹操作");
    expect(screen.queryByText(/选择轨迹查看/)).toBeNull();
  });
});
