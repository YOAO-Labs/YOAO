import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tasksApi } from "@/api/tasks";
import type { VideoFrameOut, VideoFramePrefetchResponse } from "@/types";
import { useVideoFramePreview } from "./useVideoFramePreview";

vi.mock("@/api/videoDerivatives", () => ({
  useVideoDerivativeOwnerKey: () => "owner-1",
  videoDerivativeOwnerKey: () => "owner-1",
  videoDerivativeKey: (frame: { output_id?: string | null }) => frame.output_id ?? "out-1",
}));

function readyFrame(frameIndex: number): VideoFrameOut {
  return {
    frame_index: frameIndex,
    width: 320,
    format: "webp",
    status: "ready",
    url: `https://example.test/frame-${frameIndex}.webp`,
    retry_after: null,
    error: null,
    output_id: `out-${frameIndex}`,
    metadata_generation_id: "gen-1",
  };
}

describe("useVideoFramePreview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("debounces rapid hover sweeps into a single getVideoFrame request", async () => {
    const getVideoFrame = vi
      .spyOn(tasksApi, "getVideoFrame")
      .mockImplementation(async (_taskId, frameIndex) => readyFrame(frameIndex));
    const prefetchVideoFrames = vi.spyOn(tasksApi, "prefetchVideoFrames").mockResolvedValue({
      dataset_item_id: "item-1",
      task_id: "task-1",
      frames: [],
    } as VideoFramePrefetchResponse);

    const { result } = renderHook(() =>
      useVideoFramePreview({
        taskId: "task-1",
        maxFrame: 100,
        metadataGenerationId: "gen-1",
      }),
    );

    act(() => {
      for (let f = 10; f <= 25; f++) {
        result.current.previewFor(f);
        vi.advanceTimersByTime(16);
      }
    });

    expect(getVideoFrame).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(getVideoFrame).toHaveBeenCalledTimes(1);
    expect(getVideoFrame).toHaveBeenCalledWith(
      "task-1",
      25,
      { width: 320, format: "webp" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(result.current.preview?.status).toBe("ready");
    expect(result.current.preview?.frameIndex).toBe(25);
    expect(prefetchVideoFrames.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("does not overlap window prefetch requests while one is in flight", async () => {
    vi.spyOn(tasksApi, "getVideoFrame").mockImplementation(async (_taskId, frameIndex) =>
      readyFrame(frameIndex),
    );
    let resolvePrefetch!: (value: VideoFramePrefetchResponse) => void;
    const prefetchVideoFrames = vi.spyOn(tasksApi, "prefetchVideoFrames").mockImplementation(
      () =>
        new Promise<VideoFramePrefetchResponse>((resolve) => {
          resolvePrefetch = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useVideoFramePreview({
        taskId: "task-1",
        maxFrame: 100,
        metadataGenerationId: "gen-1",
        anchorPrefetchCount: 0,
      }),
    );

    act(() => {
      result.current.previewFor(10);
    });
    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    const callsAfterFirst = prefetchVideoFrames.mock.calls.length;
    expect(callsAfterFirst).toBe(2);

    act(() => {
      vi.advanceTimersByTime(300);
      result.current.previewFor(20);
    });
    await act(async () => {
      vi.advanceTimersByTime(80);
      await Promise.resolve();
    });

    expect(prefetchVideoFrames).toHaveBeenCalledTimes(callsAfterFirst);

    await act(async () => {
      resolvePrefetch({ dataset_item_id: "item-1", task_id: "task-1", frames: [] });
      await Promise.resolve();
    });
  });
});
