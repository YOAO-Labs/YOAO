import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackDock } from "./PlaybackDock";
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

  it("renders per-frame 2D camera density indicators and multimodal tooltips in timeline and scrubber", () => {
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

    const model: PlaybackDockModel = {
      ...buildModel(0, 4),
      lanes: [
        {
          kind: "density",
          secondaryLabel: "前视",
          bins: [
            { range: { from: asFrame(0), to: asFrame(0) }, count: 3, secondaryCount: 1 },
            { range: { from: asFrame(1), to: asFrame(1) }, count: 0, secondaryCount: 2 },
            { range: { from: asFrame(2), to: asFrame(2) }, count: 2, secondaryCount: 0 },
            { range: { from: asFrame(3), to: asFrame(3) }, count: 0, secondaryCount: 0 },
          ],
        },
      ],
    };

    const { container: timelineContainer } = render(
      <PlaybackTimeline
        model={model}
        timelineWindow={{ from: 0, to: 3 }}
        onTimelineWindowChange={() => {}}
        tabs={OVERVIEW_ONLY}
        onTabsChange={() => {}}
      />,
    );

    const tracks = timelineContainer.querySelector(".cursor-pointer");
    expect(tracks).not.toBeNull();
    act(() => {
      for (const observer of observers) {
        if (!tracks || !observer.targets.has(tracks)) continue;
        observer.cb(
          [
            {
              target: tracks,
              contentRect: { width: 400, height: 144 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      }
    });

    const cameraBars = screen.getAllByTestId("playback-dock-camera-density");
    expect(cameraBars).toHaveLength(2);
    const binGroups = screen.getAllByTestId("playback-dock-density-bin");
    expect(binGroups).toHaveLength(3);
    const titles = binGroups.map((el) => el.querySelector("title")?.textContent ?? "");
    expect(titles).toContain("帧 0 · 3D: 3 · 前视: 1");
    expect(titles).toContain("帧 1 · 3D: 0 · 前视: 2");
    expect(titles).toContain("帧 2 · 3D: 2 · 前视: 0");

    const { container } = render(
      <PlaybackDock
        source={{ kind: "ready", model }}
        layout={{ expanded: false, height: 244 }}
        onLayoutChange={() => {}}
        tabs={OVERVIEW_ONLY}
        onTabsChange={() => {}}
        maxTimelineHeight={420}
        constrainedReason={null}
      />,
    );
    expect(screen.getAllByTestId("playback-scrubber-camera-density")).toHaveLength(2);
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]');
    expect(slider).not.toBeNull();
    vi.spyOn(slider!, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 24,
      right: 300,
      bottom: 24,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    fireEvent.pointerMove(slider!, { clientX: 100 });
    expect(screen.getByText(/3D: 0 · 前视: 2/)).toBeInTheDocument();
  });

  it("supports controlled timeline window, banner slot, selected keyframe diamonds, and clickable issue markers", () => {
    const onSeekIssueFrame = vi.fn();
    const onSeek = vi.fn();
    const onWindowUserChange = vi.fn();
    const model: PlaybackDockModel = {
      ...buildModel(10, 100),
      lanes: [
        {
          kind: "object",
          trackId: "trk-1",
          label: "#1 car",
          color: "#22c55e",
          selected: true,
          segments: [{ from: asFrame(0), to: asFrame(20) }],
          keyframes: [asFrame(0), asFrame(20)],
        },
        {
          kind: "markers",
          purpose: "issue",
          markers: [{ frame: asFrame(17), label: "问题 F17", tone: "danger" }],
        },
      ],
      commands: {
        ...buildModel(10, 100).commands,
        seek: onSeek,
        seekIssueFrame: onSeekIssueFrame,
      },
    };

    render(
      <PlaybackDock
        source={{ kind: "ready", model }}
        layout={{ expanded: true, height: 244 }}
        onLayoutChange={() => {}}
        tabs={OVERVIEW_ONLY}
        onTabsChange={() => {}}
        maxTimelineHeight={420}
        constrainedReason={null}
        timelineWindow={{ from: 5, to: 55 }}
        onTimelineWindowUserChange={onWindowUserChange}
        banner={<div data-testid="custom-dock-banner">review-scope</div>}
        testId="video-playback-dock"
      />,
    );

    const dock = screen.getByTestId("video-playback-dock");
    expect(dock).toHaveAttribute("data-window-start", "5");
    expect(dock).toHaveAttribute("data-window-end", "55");
    expect(screen.getByTestId("custom-dock-banner")).toHaveTextContent("review-scope");
    expect(screen.getAllByTestId("playback-dock-track-keyframe")).toHaveLength(2);

    const marker = screen.getByTestId("video-issue-marker");
    expect(marker).toHaveAttribute("title", "问题 · F 17");
    expect(marker).toHaveAttribute("data-workbench-issue-navigation", "");
    fireEvent.click(marker);
    expect(onSeekIssueFrame).toHaveBeenCalledWith(17);
    expect(onSeek).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("playback-dock-zoom-reset"));
    expect(onWindowUserChange).toHaveBeenCalledWith({ from: 0, to: 99 });
  });
});
