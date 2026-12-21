import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { videoDerivativeKey } from "@/api/videoDerivatives";
import {
  clearVideoFrameGpuSinksForTesting,
  registerDirectVideoRenderChannel,
  registerVideoFrameGpuSink,
  type VideoFrameGpuResidency,
} from "../engine-gpu/videoFrameSinkRegistry";
import { WEBCODECS_FLAG_STORAGE_KEY } from "./useVideoChunkDecoder";
import { useVideoPreciseFrame } from "./useVideoPreciseFrame";
import type {
  VideoWorkerDecodeFrameOutcome,
  VideoWorkerDecodeVideoFrameOutcome,
} from "./videoDecodeWorkerClient";

const worker = vi.hoisted(() => ({
  bitmap: vi.fn<() => Promise<VideoWorkerDecodeFrameOutcome>>(),
  raw: vi.fn<() => Promise<VideoWorkerDecodeVideoFrameOutcome>>(),
  direct: vi.fn<
    () => Promise<{
      ok: true;
      width: number;
      height: number;
      frameIndex: number;
      gopStartDecodeIndex: number;
      targetTimestampUs: number;
      codec: string;
      demuxMs: number;
      queueMs: number;
      codecMs: number;
      stats: typeof frameOutcome.stats;
    }>
  >(),
}));

vi.mock(import("@/api/videoDerivatives"), async (importOriginal) => ({
  ...(await importOriginal()),
  useVideoDerivativeOwnerKey: () => "recovery-owner",
}));
vi.mock("./videoDecodeWorkerClient", () => ({
  canUseVideoDecodeWorker: () => true,
  VideoDecodeWorkerClient: class {
    available = true;
    decodeVideoFrame = worker.raw;
    decodeFrame = worker.bitmap;
    decodeVideoFrameToRenderPort = worker.direct;
    hasAttachedRenderPort = () => true;
    attachRenderPort = async () => true;
    cancelRenderTarget = vi.fn();
    clear() {}
    reset() {}
    dispose() {}
  },
}));

const owner = "recovery-owner";
const task = "recovery-task";
const item = "recovery-item";
const generation = "653b91ef-9ab7-4e31-a6e8-87cb34c912a1";
const scope = "recovery-stage";
const chunk = {
  metadata_generation_id: generation,
  output_id: "2f9d9655-5c07-4f9f-a382-703ded5fb846",
  sha256: "a".repeat(64),
  status: "ready",
  url: "https://example.test/video-chunk",
};
const frameOutcome = {
  ok: true,
  width: 640,
  height: 360,
  frameIndex: 4,
  gopStartDecodeIndex: 0,
  targetTimestampUs: 160_000,
  codec: "avc1.42001e",
  demuxMs: 0.5,
  queueMs: 1,
  codecMs: 2,
  bitmapMs: 0,
  stats: {
    state: "ready",
    activeDecoders: 1,
    liveVideoFrames: 0,
    lastQueueMs: 1,
    lastCodecMs: 2,
    cursor: 4,
    submits: 5,
    sessionCreates: 1,
    resets: 0,
    disposals: 0,
    errors: 0,
    duplicateOutputs: 0,
  },
} as const;

function pendingRawFrame() {
  let finish: (result: VideoWorkerDecodeVideoFrameOutcome) => void = () => {};
  worker.raw.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  return { finish };
}

const makeFrame = () => new VideoFrame(document.createElement("canvas"), { timestamp: 160_000 });

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function renderPrecise() {
  return renderHook(
    ({ frameIndex }) =>
      useVideoPreciseFrame({
        taskId: task,
        gpuSinkScopeKey: scope,
        metadataGenerationId: generation,
        frameIndex,
        enabled: true,
        bitmapBudgetBytes: 2_000_000,
        chunkBudgetBytes: 2_000_000,
        prefetchFrames: 0,
      }),
    { wrapper, initialProps: { frameIndex: 4 } },
  );
}

beforeEach(() => {
  localStorage.setItem(WEBCODECS_FLAG_STORAGE_KEY, "1");
  vi.stubGlobal("VideoDecoder", class {});
  vi.stubGlobal("EncodedVideoChunk", class {});
  vi.stubGlobal("createImageBitmap", vi.fn());
  vi.stubGlobal(
    "VideoFrame",
    class {
      close = vi.fn();
    },
  );
  vi.stubGlobal(
    "ImageBitmap",
    class {
      width = 640;
      height = 360;
      close = vi.fn();
    },
  );
  worker.bitmap.mockReset();
  worker.raw.mockReset();
  worker.direct.mockReset();
  queryClient = new QueryClient();
  const chunkIdentity = videoDerivativeKey(chunk);
  queryClient.setQueryData(["video-manifest-v2", owner, task, generation], {
    metadata_generation_id: generation,
    dataset_item_id: item,
    chunk_size_frames: 10,
  });
  queryClient.setQueryData(["video-chunk", owner, task, generation, item, 0], chunk);
  queryClient.setQueryData(["video-chunk-samples", owner, task, item, 0, chunkIdentity], {
    ...chunk,
    samples: [],
  });
  queryClient.setQueryData(
    ["video-chunk-bytes", owner, task, item, 0, chunkIdentity, 0],
    new ArrayBuffer(1),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  localStorage.removeItem(WEBCODECS_FLAG_STORAGE_KEY);
  clearVideoFrameGpuSinksForTesting();
  vi.unstubAllGlobals();
});

describe("precise frame recovery", () => {
  it("re-decodes the same paused frame as a portable bitmap after its GPU texture is retired", async () => {
    const raw = makeFrame();
    const bitmap = new ImageBitmap();
    worker.raw.mockResolvedValueOnce({ ...frameOutcome, videoFrame: raw });
    worker.bitmap.mockResolvedValueOnce({ ...frameOutcome, bitmap, bitmapMs: 1 });
    registerVideoFrameGpuSink(scope, () => true);
    const { result, unmount } = renderPrecise();
    await waitFor(() =>
      expect(result.current.bitmap).toMatchObject({ frameIndex: 4, gpuResident: true }),
    );
    expect(raw.close).toHaveBeenCalledTimes(1);
    act(() => result.current.markFramePainted(4));
    expect(result.current.performance.paintedFrameIndex).toBe(4);

    const replacement = vi.fn(() => true);
    act(() => {
      registerVideoFrameGpuSink(scope, replacement);
    });
    expect(result.current.performance.paintedFrameIndex).toBeNull();
    await waitFor(() => expect(result.current.bitmap?.bitmap).toBe(bitmap));
    expect(result.current.bitmap?.frameIndex).toBe(4);
    expect(result.current.performance.paintedFrameIndex).toBeNull();
    expect(replacement).not.toHaveBeenCalled();
    unmount();
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("does not submit a late transferred frame into a replacement sink", async () => {
    const retired = vi.fn(() => true);
    const replacement = vi.fn(() => true);
    const videoFrame = makeFrame();
    const bitmap = new ImageBitmap();
    const pending = pendingRawFrame();
    worker.bitmap.mockResolvedValueOnce({ ...frameOutcome, bitmap, bitmapMs: 1 });
    const unregister = registerVideoFrameGpuSink(scope, retired);
    const { result } = renderPrecise();
    await waitFor(() => expect(worker.raw).toHaveBeenCalledTimes(1));

    registerVideoFrameGpuSink(scope, replacement);
    unregister();
    await act(async () => pending.finish({ ...frameOutcome, videoFrame }));
    await waitFor(() => expect(result.current.bitmap?.bitmap).toBe(bitmap));
    expect(retired).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(videoFrame.close).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a newer paused frame with the late result of a previous seek", async () => {
    const sink = vi.fn((_payload: { frameIndex: number }) => true);
    const pending = pendingRawFrame();
    const videoFrame = makeFrame();
    const newerFrame = new VideoFrame(document.createElement("canvas"), { timestamp: 200_000 });
    worker.raw.mockResolvedValueOnce({
      ...frameOutcome,
      frameIndex: 5,
      targetTimestampUs: 200_000,
      videoFrame: newerFrame,
    });
    registerVideoFrameGpuSink(scope, sink);
    const { result, rerender } = renderPrecise();
    await waitFor(() => expect(worker.raw).toHaveBeenCalledTimes(1));

    rerender({ frameIndex: 5 });
    await waitFor(() => expect(result.current.bitmap?.frameIndex).toBe(5));
    await act(async () => pending.finish({ ...frameOutcome, videoFrame }));
    expect(sink.mock.calls.map(([payload]) => payload.frameIndex)).toEqual([5]);
    expect(result.current.bitmap?.frameIndex).toBe(5);
    expect(videoFrame.close).toHaveBeenCalledTimes(1);
    expect(newerFrame.close).toHaveBeenCalledTimes(1);
  });

  it("closes an in-flight result after the paused decode owner unmounts", async () => {
    const sink = vi.fn(() => true);
    const pending = pendingRawFrame();
    const videoFrame = makeFrame();
    registerVideoFrameGpuSink(scope, sink);
    const { unmount } = renderPrecise();
    await waitFor(() => expect(worker.raw).toHaveBeenCalledTimes(1));

    unmount();
    await act(async () => pending.finish({ ...frameOutcome, videoFrame }));
    expect(sink).not.toHaveBeenCalled();
    expect(videoFrame.close).toHaveBeenCalledTimes(1);
  });

  it("re-decodes direct-channel frame A after rapid A -> uncached B -> A target switch invalidates residency A", async () => {
    let activeResidency: VideoFrameGpuResidency | null = null;
    let currentFrame = 4;
    let currentGeneration = 1;
    const invalidateActive = () => {
      activeResidency?.invalidate();
      activeResidency = null;
    };

    registerDirectVideoRenderChannel(scope, {
      channelId: "direct-test",
      attachDecodePort: () => true,
      getActiveTarget: () => ({
        sourceIdentity: "video-1",
        generation: currentGeneration,
        frameIndex: currentFrame,
      }),
      registerDirectResidency: (fi, gen) => {
        if (fi !== currentFrame || gen !== currentGeneration) return null;
        invalidateActive();
        const listeners = new Set<() => void>();
        const res: VideoFrameGpuResidency = {
          frameToken: gen * 100 + fi,
          isCurrent: () => activeResidency === res,
          subscribe: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          invalidate: () => {
            if (activeResidency !== res) return;
            activeResidency = null;
            listeners.forEach((fn) => fn());
            listeners.clear();
          },
        };
        activeResidency = res;
        return res;
      },
      invalidateFrame: invalidateActive,
    });

    worker.direct.mockResolvedValueOnce({ ...frameOutcome, frameIndex: 4 });
    let finishB!: (val: {
      ok: true;
      width: number;
      height: number;
      frameIndex: number;
      gopStartDecodeIndex: number;
      targetTimestampUs: number;
      codec: string;
      demuxMs: number;
      queueMs: number;
      codecMs: number;
      stats: typeof frameOutcome.stats;
    }) => void;
    worker.direct.mockReturnValueOnce(
      new Promise((resolve) => {
        finishB = resolve;
      }),
    );
    const recoveredBitmap = new ImageBitmap();
    worker.bitmap.mockResolvedValueOnce({
      ...frameOutcome,
      frameIndex: 4,
      bitmap: recoveredBitmap,
      bitmapMs: 1,
    });

    const { result, rerender, unmount } = renderPrecise();
    await waitFor(() =>
      expect(result.current.bitmap).toMatchObject({ frameIndex: 4, gpuResident: true }),
    );

    currentFrame = 5;
    currentGeneration = 2;
    rerender({ frameIndex: 5 });
    act(() => {
      invalidateActive();
    });
    await waitFor(() => expect(worker.direct).toHaveBeenCalledTimes(2));
    expect(worker.bitmap).not.toHaveBeenCalled();

    currentFrame = 4;
    currentGeneration = 3;
    rerender({ frameIndex: 4 });
    act(() => {
      invalidateActive();
    });

    await waitFor(() => expect(result.current.bitmap?.bitmap).toBe(recoveredBitmap));
    expect(result.current.bitmap?.frameIndex).toBe(4);
    expect(worker.bitmap).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishB({ ...frameOutcome, frameIndex: 5 });
    });
    unmount();
  });
});
