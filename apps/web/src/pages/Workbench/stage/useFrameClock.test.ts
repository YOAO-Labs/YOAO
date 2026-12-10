import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameTimebase } from "./frameTimebase";
import { useFrameClock } from "./useFrameClock";

type VideoFrameCb = (now: DOMHighResTimeStamp, metadata: { mediaTime: number }) => void;

function createFakeVideo(options: { withRvfc?: boolean; initialTime?: number } = {}) {
  const { withRvfc = true, initialTime = 0 } = options;
  const video = document.createElement("video");
  let currentTime = initialTime;
  let ended = false;
  let nextHandle = 1;
  const rvfcCallbacks = new Map<number, VideoFrameCb>();
  const currentTimeWrites: number[] = [];

  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTimeWrites.push(value);
      currentTime = value;
    },
  });
  Object.defineProperty(video, "ended", {
    configurable: true,
    get: () => ended,
  });

  if (withRvfc) {
    Object.defineProperty(video, "requestVideoFrameCallback", {
      configurable: true,
      value: vi.fn((cb: VideoFrameCb) => {
        const handle = nextHandle++;
        rvfcCallbacks.set(handle, cb);
        return handle;
      }),
    });
    Object.defineProperty(video, "cancelVideoFrameCallback", {
      configurable: true,
      value: vi.fn((handle: number) => {
        rvfcCallbacks.delete(handle);
      }),
    });
  } else {
    Object.defineProperty(video, "requestVideoFrameCallback", {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(video, "cancelVideoFrameCallback", {
      configurable: true,
      value: undefined,
    });
  }

  return {
    video,
    currentTimeWrites,
    setTime(value: number) {
      currentTime = value;
    },
    setEnded(value: boolean) {
      ended = value;
    },
    emitRvfc(mediaTime: number) {
      const entries = [...rvfcCallbacks.entries()];
      rvfcCallbacks.clear();
      for (const [, cb] of entries) {
        cb(performance.now(), { mediaTime });
      }
    },
    emitEvent(type: string) {
      video.dispatchEvent(new Event(type));
    },
  };
}

describe("useFrameClock", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores timeupdate ahead of requestVideoFrameCallback during active playback", () => {
    const fake = createFakeVideo({ withRvfc: true, initialTime: 0 });
    const timebase: FrameTimebase = {
      fps: 12,
      frameCount: 72,
      source: "estimated",
      ptsMs: null,
      durationMs: 6000,
    };
    const emitted: number[] = [];
    const videoRef = { current: fake.video };

    renderHook(() =>
      useFrameClock({
        videoRef,
        sourceKey: "src-1",
        frameIndex: emitted[emitted.length - 1] ?? 0,
        timebase,
        isPlaying: true,
        onFrameChange: (frame) => emitted.push(frame),
      }),
    );

    act(() => {
      fake.emitRvfc(1.0);
    });
    expect(emitted).toEqual([12]);

    act(() => {
      fake.setTime(1.12);
      fake.emitEvent("timeupdate");
    });
    expect(emitted).toEqual([12]);

    act(() => {
      fake.emitRvfc(1.0833);
    });
    expect(emitted).toEqual([12, 13]);

    act(() => {
      fake.setTime(6.0);
      fake.setEnded(true);
      fake.emitEvent("timeupdate");
    });
    expect(emitted).toEqual([12, 13, 71]);
  });

  it("still uses timeupdate during playback when requestVideoFrameCallback is unavailable", () => {
    const fake = createFakeVideo({ withRvfc: false, initialTime: 0 });
    const timebase: FrameTimebase = {
      fps: 12,
      frameCount: 72,
      source: "estimated",
      ptsMs: null,
      durationMs: 6000,
    };
    const emitted: number[] = [];
    const videoRef = { current: fake.video };

    renderHook(() =>
      useFrameClock({
        videoRef,
        sourceKey: "src-fallback",
        frameIndex: 0,
        timebase,
        isPlaying: true,
        onFrameChange: (frame) => emitted.push(frame),
      }),
    );

    act(() => {
      fake.setTime(1.0);
      fake.emitEvent("timeupdate");
    });
    expect(emitted).toEqual([12]);
  });

  it("does not trigger a backward seek when playback finishes on the final frame", () => {
    const ptsMs = Array.from({ length: 900 }, (_, i) => Math.round((i / 29.971) * 1000));
    const timebase: FrameTimebase = {
      fps: 29.971,
      frameCount: 900,
      source: "ffprobe",
      ptsMs,
      durationMs: 30029,
    };
    const fake = createFakeVideo({ withRvfc: true, initialTime: 30.029 });
    fake.setEnded(true);
    const videoRef = { current: fake.video };
    const onFrameChange = vi.fn();

    const { result, rerender } = renderHook(
      ({ isPlaying, frameIndex }: { isPlaying: boolean; frameIndex: number }) =>
        useFrameClock({
          videoRef,
          sourceKey: "src-4k",
          frameIndex,
          timebase,
          isPlaying,
          onFrameChange,
        }),
      { initialProps: { isPlaying: true, frameIndex: 899 } },
    );

    rerender({ isPlaying: false, frameIndex: 899 });

    expect(fake.currentTimeWrites).toEqual([]);
    expect(result.current.isSeeking).toBe(false);
    expect(result.current.diagnostics.seekCount).toBe(0);

    rerender({ isPlaying: false, frameIndex: 898 });

    expect(fake.currentTimeWrites).toHaveLength(1);
    expect(result.current.diagnostics.seekCount).toBe(1);
  });
});
