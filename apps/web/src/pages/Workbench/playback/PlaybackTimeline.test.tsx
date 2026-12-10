import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackTimeline } from "./PlaybackTimeline";
import { OVERVIEW_ONLY, asFrame, type PlaybackDockModel } from "./playbackDockModel";

function buildModel(frame: number, frameCount = 72): PlaybackDockModel {
  return {
    axis: { frameCount },
    frame: asFrame(frame),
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
  };
}

describe("PlaybackTimeline", () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
  });

  it("clamps the playhead within track bounds at the final frame and prevents horizontal scrollbars", () => {
    const observers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];

    class MockResizeObserver implements ResizeObserver {
      private readonly entry: { cb: ResizeObserverCallback; targets: Set<Element> };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, targets: new Set<Element>() };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        this.entry.targets.clear();
      }
    }

    globalThis.ResizeObserver = MockResizeObserver;

    const { container } = render(
      <PlaybackTimeline
        model={buildModel(71, 72)}
        timelineWindow={{ from: 0, to: 71 }}
        onTimelineWindowChange={() => {}}
        tabs={OVERVIEW_ONLY}
        onTabsChange={() => {}}
      />,
    );

    const scrollContainer = container.querySelector(".overflow-y-auto");
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).toContain("overflow-x-hidden");

    const tracks = container.querySelector(".cursor-pointer");
    expect(tracks).not.toBeNull();
    expect(tracks?.className).toContain("overflow-hidden");

    act(() => {
      for (const observer of observers) {
        if (!tracks || !observer.targets.has(tracks)) continue;
        observer.cb(
          [
            {
              target: tracks,
              contentRect: { width: 1064.6, height: 144 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      }
    });

    const playhead = tracks?.querySelector<HTMLSpanElement>("span.bg-primary");
    expect(playhead).not.toBeNull();
    expect(playhead?.style.getPropertyValue("--playhead-x")).toBe("1063px");
  });
});
