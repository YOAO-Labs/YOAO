import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import { VideoTrackPanel, type TrackFilter } from "./VideoTrackPanel";
import { VideoTrackSidebar } from "./VideoTrackSidebar";
import * as geometry from "./videoStageGeometry";
import type { VideoTrackAnnotation, VideoManagedTrackAnnotation } from "./videoStageTypes";

const tracks = [
  {
    id: "ann",
    class_name: "car",
    geometry: {
      type: "video_track_bbox",
      track_id: "car1",
      keyframes: [6, 0].map((frame_index) => ({
        frame_index,
        bbox: { x: 0, y: 0, w: 1, h: 1 },
        source: "manual",
      })),
    },
  },
] as VideoTrackAnnotation[];

function panel(visible: boolean, frameIndex: number, trackFilter: TrackFilter, onSelect = vi.fn()) {
  return (
    <WorkbenchPanelVisibleContext.Provider value={visible}>
      <VideoTrackPanel
        frameIndex={frameIndex}
        videoTracks={tracks}
        trackFilter={trackFilter}
        selectedId="ann"
        selectedTrackIds={new Set(["ann"])}
        selectedTrack={tracks[0]}
        readOnly={false}
        hiddenTrackIds={new Set()}
        lockedTrackIds={new Set()}
        onSelect={onSelect}
        onToggleHiddenTrack={vi.fn()}
        onToggleLockedTrack={vi.fn()}
      />
    </WorkbenchPanelVisibleContext.Provider>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("skips both mask and box frame lookups in the background roster", () => {
  const lookup = vi.spyOn(geometry, "resolveTrackAtFrame");
  const maskLookup = vi.spyOn(geometry, "resolveVideoMaskTrackAtFrame");
  const mask = {
    ...tracks[0],
    id: "mask",
    geometry: {
      type: "video_track_mask",
      track_id: "m1",
      keyframes: [0, 6].map((frame_index) => ({
        frame_index,
        source: "manual",
        mask: {
          encoding: "coco_rle_ref",
          size: [2, 3],
          object_key: "mask",
          sha256: "a".repeat(64),
          runs: 4,
          bytes: 64,
        },
      })),
    },
  } as VideoManagedTrackAnnotation;
  const annotations = [...tracks, mask];
  const sidebar = (visible: boolean, frameIndex: number) => (
    <WorkbenchPanelVisibleContext.Provider value={visible}>
      <VideoTrackSidebar
        annotations={annotations}
        selectedId="ann"
        frameIndex={frameIndex}
        trackFilter="current"
        readOnly={false}
        hiddenTrackIds={new Set()}
        lockedTrackIds={new Set()}
        onUpdate={vi.fn()}
        onSelect={vi.fn()}
        onToggleHiddenTrack={vi.fn()}
        onToggleLockedTrack={vi.fn()}
      />
    </WorkbenchPanelVisibleContext.Provider>
  );
  const view = render(sidebar(true, 0));
  const row = view.getByTestId("video-mask-track-mask");
  expect(row).toHaveTextContent("保持 F0");
  lookup.mockClear();
  maskLookup.mockClear();
  view.rerender(sidebar(false, 4));
  view.rerender(sidebar(false, 5));
  expect(lookup).not.toHaveBeenCalled();
  expect(maskLookup).not.toHaveBeenCalled();
  view.rerender(sidebar(true, 5));
  expect(view.getByTestId("video-mask-track-mask")).toBe(row);
  expect(row).toHaveTextContent("保持 F6");
});

it.each(["all", "current"] as const)(
  "skips hidden row work and reveals the latest frame (%s)",
  (filter) => {
    const resolve = vi.spyOn(geometry, "resolveTrackAtFrame");
    const view = render(panel(true, 0, filter));
    const row = view.getByTestId("video-track-row");
    expect(row).toHaveTextContent("F0-F6");
    expect(view.getByTestId("video-track-current-source")).toHaveTextContent("manual");
    expect(resolve).toHaveBeenCalled();
    resolve.mockClear();
    view.rerender(panel(false, 1, filter));
    view.rerender(panel(false, 2, filter));
    expect(resolve).not.toHaveBeenCalled();
    const select = vi.fn();
    view.rerender(panel(true, 3, filter, select));
    expect(view.getByTestId("video-track-row")).toBe(row);
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(view.getByTestId("video-track-current-source")).toHaveTextContent("interpolated");
    fireEvent.click(row);
    expect(select).toHaveBeenCalledWith("ann", { toggle: false });
  },
);

it("applies the current-frame filter when an initially hidden panel opens", () => {
  const view = render(panel(false, 0, "current"));
  expect(view.queryByTestId("video-track-row")).toBeNull();
  view.rerender(panel(true, 8, "current"));
  expect(view.getByText("当前帧暂无轨迹。")).toBeVisible();
  view.rerender(panel(true, 6, "current"));
  expect(view.getByTestId("video-track-row")).toHaveTextContent("2 关键帧 · F0-F6 · 关键帧");
});
