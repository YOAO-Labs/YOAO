import { describe, expect, it } from "vitest";

import {
  OVERVIEW_ONLY,
  asFrame,
  closeTimelineTab,
  formatTimecode,
  isRunning,
  openTimelineTab,
  playbackStatusText,
  type PlaybackDockModel,
} from "./playbackDockModel";

function baseModel(overrides: Partial<PlaybackDockModel> = {}): PlaybackDockModel {
  return {
    axis: { frameCount: 100 },
    frame: asFrame(10),
    phase: { kind: "paused" },
    playBlockedReason: null,
    error: null,
    rates: [{ value: 1, label: "1×" }],
    rate: 1,
    largeFrameStep: 10,
    bufferedRanges: [],
    loop: null,
    lanes: [],
    commands: {
      play: () => {},
      pause: () => {},
      seek: () => {},
      step: () => {},
      seekKeyframe: () => {},
      setRate: () => {},
    },
    ...overrides,
  };
}

describe("timeline tab state transitions", () => {
  it("opens detail tabs without duplicates and activates them", () => {
    const t1 = openTimelineTab(OVERVIEW_ONLY, "annotations");
    expect(t1).toEqual({ open: ["annotations"], active: "annotations" });

    const t2 = openTimelineTab(t1, "tracks");
    expect(t2).toEqual({ open: ["annotations", "tracks"], active: "tracks" });

    const t3 = openTimelineTab(t2, "annotations");
    expect(t3).toEqual({ open: ["annotations", "tracks"], active: "annotations" });
  });

  it("closing the active tab activates its left neighbor or overview", () => {
    const both = openTimelineTab(openTimelineTab(OVERVIEW_ONLY, "annotations"), "tracks");
    expect(closeTimelineTab(both, "tracks")).toEqual({
      open: ["annotations"],
      active: "annotations",
    });

    const onlyAnnotations = openTimelineTab(OVERVIEW_ONLY, "annotations");
    expect(closeTimelineTab(onlyAnnotations, "annotations")).toEqual(OVERVIEW_ONLY);
  });

  it("closing an inactive tab preserves the active tab", () => {
    const both = openTimelineTab(openTimelineTab(OVERVIEW_ONLY, "annotations"), "tracks");
    expect(closeTimelineTab(both, "annotations")).toEqual({
      open: ["tracks"],
      active: "tracks",
    });
  });
});

describe("playbackStatusText and helpers", () => {
  it("reports running phases accurately", () => {
    expect(isRunning({ kind: "paused" })).toBe(false);
    expect(isRunning({ kind: "committing", target: asFrame(5) })).toBe(false);
    expect(isRunning({ kind: "playing" })).toBe(true);
    expect(isRunning({ kind: "buffering" })).toBe(true);
    expect(isRunning({ kind: "stalled", since: 0 })).toBe(true);
    expect(isRunning({ kind: "jogging", direction: -1, rate: 4 })).toBe(true);
  });

  it("formats status text for blocked, buffering, jogging, and committing", () => {
    expect(playbackStatusText(baseModel({ playBlockedReason: "有未保存修改" }))).toBe(
      "有未保存修改",
    );
    expect(playbackStatusText(baseModel({ phase: { kind: "buffering" } }))).toBe("缓冲中");
    expect(
      playbackStatusText(baseModel({ phase: { kind: "jogging", direction: -1, rate: 4 } })),
    ).toBe("快退 ×4");
    expect(
      playbackStatusText(baseModel({ phase: { kind: "committing", target: asFrame(42) } })),
    ).toBe("正在切换到第 42 帧");
  });

  it("formats timecodes with milliseconds and optional hours", () => {
    expect(formatTimecode(0)).toBe("00:00.000");
    expect(formatTimecode(41.133)).toBe("00:41.133");
    expect(formatTimecode(3661.5)).toBe("1:01:01.500");
  });
});
