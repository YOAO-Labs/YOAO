import { describe, expect, it, vi } from "vitest";
import type { VideoChunkSamplesResponse } from "@/types";
import type { VideoDecodeWorkerRequest, VideoDecodeWorkerResponse } from "./videoDecode.worker";
import { VideoDecodeWorkerClient, type VideoWorkerLike } from "./videoDecodeWorkerClient";

const SAMPLE_RESPONSE: VideoChunkSamplesResponse = {
  dataset_item_id: "item-1",
  chunk_id: 0,
  codec_string: "avc1.42001e",
  width: 640,
  height: 360,
  description: "AQ==",
  samples: [
    {
      frame_index: 0,
      is_keyframe: true,
      offset_in_chunk: 0,
      size_bytes: 4,
      pts_ms: 0,
      duration_ms: 40,
    },
  ],
};

function makeFakeBitmap(width = 640, height = 360) {
  return {
    width,
    height,
    close: vi.fn(),
  } as unknown as ImageBitmap;
}

class FakeVideoFrame {
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly close = vi.fn();

  constructor(width = 1920, height = 1080) {
    this.displayWidth = width;
    this.displayHeight = height;
  }
}

function makeFakeStats() {
  return {
    state: "ready" as const,
    activeDecoders: 1,
    liveVideoFrames: 0,
    lastQueueMs: 1,
    lastCodecMs: 2,
    cursor: 0,
    submits: 1,
    sessionCreates: 1,
    resets: 0,
    disposals: 0,
    errors: 0,
    duplicateOutputs: 0,
  };
}

describe("VideoDecodeWorkerClient", () => {
  it("caches chunk bytes in worker after first decode and re-attaches on eviction miss", async () => {
    const received: VideoDecodeWorkerRequest[] = [];
    const storedChunks = new Set<string>();
    const worker: VideoWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage(msg) {
        received.push(msg);
        if (msg.op === "decodeFrame") {
          if (msg.chunkBytes) storedChunks.add(msg.chunkKey);
          if (!storedChunks.has(msg.chunkKey)) {
            this.onmessage?.({
              data: { id: msg.id, ok: false, reason: "chunk_missing" },
            } as MessageEvent<VideoDecodeWorkerResponse>);
            return;
          }
          const bitmap = makeFakeBitmap();
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              op: "decodeFrame",
              bitmap,
              width: 640,
              height: 360,
              frameIndex: msg.targetFrameIndex,
              gopStartDecodeIndex: 0,
              targetTimestampUs: 0,
              codec: "avc1.42001e",
              demuxMs: 0.5,
              queueMs: 1,
              codecMs: 2,
              bitmapMs: 1,
              stats: makeFakeStats(),
            },
          } as MessageEvent<VideoDecodeWorkerResponse>);
        }
      },
    };

    const client = new VideoDecodeWorkerClient(() => worker);
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;

    const first = await client.decodeFrame({
      chunkKey: "c0",
      chunkBytes: bytes,
      samples: SAMPLE_RESPONSE,
      targetFrameIndex: 0,
      identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
      identitySuffix: "v1",
      generation: 1,
    });
    expect(first.ok).toBe(true);
    expect(received[0].op === "decodeFrame" && Boolean(received[0].chunkBytes)).toBe(true);

    const second = await client.decodeFrame({
      chunkKey: "c0",
      chunkBytes: bytes,
      samples: SAMPLE_RESPONSE,
      targetFrameIndex: 0,
      identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
      identitySuffix: "v1",
      generation: 2,
    });
    expect(second.ok).toBe(true);
    expect(received[1].op === "decodeFrame" && received[1].chunkBytes).toBeUndefined();

    storedChunks.clear();
    const third = await client.decodeFrame({
      chunkKey: "c0",
      chunkBytes: bytes,
      samples: SAMPLE_RESPONSE,
      targetFrameIndex: 0,
      identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
      identitySuffix: "v1",
      generation: 3,
    });
    expect(third.ok).toBe(true);
    expect(received.length).toBe(4);
    expect(received[3].op === "decodeFrame" && Boolean(received[3].chunkBytes)).toBe(true);

    client.dispose();
  });

  it("closes transferred ImageBitmap automatically if request was aborted before arrival", async () => {
    const delayedBitmap = makeFakeBitmap(320, 180);
    const deliverRef: { run: (() => void) | null } = { run: null };
    const worker: VideoWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage(msg) {
        if (msg.op === "decodeKeyframePreview") {
          deliverRef.run = () => {
            this.onmessage?.({
              data: {
                id: msg.id,
                ok: true,
                op: "decodeKeyframePreview",
                bitmap: delayedBitmap,
                width: 320,
                height: 180,
                keyframeIndex: 0,
              },
            } as MessageEvent<VideoDecodeWorkerResponse>);
          };
        }
      },
    };

    const client = new VideoDecodeWorkerClient(() => worker);
    const controller = new AbortController();
    const pending = client.decodeKeyframePreview({
      chunkKey: "c0",
      chunkBytes: new Uint8Array([1, 2, 3, 4]).buffer,
      samples: SAMPLE_RESPONSE,
      targetFrameIndex: 0,
      previewWidth: 320,
      signal: controller.signal,
    });
    controller.abort();
    const outcome = await pending;
    expect(outcome).toEqual({ ok: false, reason: "stale_preview" });

    deliverRef.run?.();
    expect(delayedBitmap.close).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("falls back cleanly to worker_unavailable after worker error", async () => {
    const worker: VideoWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage() {
        this.onerror?.(new ErrorEvent("error"));
      },
    };
    const client = new VideoDecodeWorkerClient(() => worker);
    const outcome = await client.decodeFrame({
      chunkKey: "c0",
      chunkBytes: new Uint8Array([1, 2, 3, 4]).buffer,
      samples: SAMPLE_RESPONSE,
      targetFrameIndex: 0,
      identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
      identitySuffix: "v1",
      generation: 1,
    });
    expect(outcome).toEqual({ ok: false, reason: "worker_unavailable" });
    expect(client.available).toBe(false);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("delivers zero-copy VideoFrame and deterministically closes frames on abort, dispose, or orphan", async () => {
    const prevVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    (globalThis as { VideoFrame?: unknown }).VideoFrame = FakeVideoFrame;
    try {
      const delayedFrames = new Map<number, { frame: FakeVideoFrame; deliver: () => void }>();
      let mode: "immediate" | "delayed" = "immediate";

      const worker: VideoWorkerLike = {
        onmessage: null,
        onerror: null,
        terminate: vi.fn(),
        postMessage(msg) {
          if (msg.op === "decodeVideoFrame") {
            const frame = new FakeVideoFrame(1920, 1080);
            const deliver = () => {
              this.onmessage?.({
                data: {
                  id: msg.id,
                  ok: true,
                  op: "decodeVideoFrame",
                  videoFrame: frame as unknown as VideoFrame,
                  width: 1920,
                  height: 1080,
                  frameIndex: msg.targetFrameIndex,
                  gopStartDecodeIndex: 0,
                  targetTimestampUs: msg.targetFrameIndex * 40_000,
                  codec: "avc1.42001e",
                  demuxMs: 0.2,
                  queueMs: 0.4,
                  codecMs: 1.1,
                  bitmapMs: 0,
                  stats: makeFakeStats(),
                },
              } as MessageEvent<VideoDecodeWorkerResponse>);
            };
            if (mode === "immediate") {
              deliver();
            } else {
              delayedFrames.set(msg.id, { frame, deliver });
            }
          }
        },
      };

      const client = new VideoDecodeWorkerClient(() => worker);
      const bytes = new Uint8Array([1, 2, 3, 4]).buffer;

      const okRes = await client.decodeVideoFrame({
        chunkKey: "c-vf",
        chunkBytes: bytes,
        samples: SAMPLE_RESPONSE,
        targetFrameIndex: 7,
        identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
        identitySuffix: "v1",
        generation: 1,
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.bitmapMs).toBe(0);
        expect(okRes.frameIndex).toBe(7);
        expect((okRes.videoFrame as unknown as FakeVideoFrame).close).not.toHaveBeenCalled();
        okRes.videoFrame.close();
      }

      mode = "delayed";
      const abortCtrl = new AbortController();
      const abortedPromise = client.decodeVideoFrame({
        chunkKey: "c-vf",
        chunkBytes: bytes,
        samples: SAMPLE_RESPONSE,
        targetFrameIndex: 8,
        identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
        identitySuffix: "v1",
        generation: 2,
        signal: abortCtrl.signal,
      });
      abortCtrl.abort();
      expect(await abortedPromise).toEqual({ ok: false, reason: "stale_request" });
      const entriesAfterAbort = [...delayedFrames.values()];
      expect(entriesAfterAbort).toHaveLength(1);
      entriesAfterAbort[0].deliver();
      expect(entriesAfterAbort[0].frame.close).toHaveBeenCalledTimes(1);
      delayedFrames.clear();

      const disposedPromise = client.decodeVideoFrame({
        chunkKey: "c-vf",
        chunkBytes: bytes,
        samples: SAMPLE_RESPONSE,
        targetFrameIndex: 9,
        identity: { taskId: "t1", datasetItemId: "item-1", chunkId: 0 },
        identitySuffix: "v1",
        generation: 3,
      });
      const entriesBeforeDispose = [...delayedFrames.values()];
      expect(entriesBeforeDispose).toHaveLength(1);
      client.dispose();
      expect(await disposedPromise).toEqual({ ok: false, reason: "worker_unavailable" });
      entriesBeforeDispose[0].deliver();
      expect(entriesBeforeDispose[0].frame.close).toHaveBeenCalledTimes(1);

      const orphanFrame = new FakeVideoFrame(1920, 1080);
      worker.onmessage?.({
        data: {
          id: 99999,
          ok: true,
          op: "decodeVideoFrame",
          videoFrame: orphanFrame as unknown as VideoFrame,
          width: 1920,
          height: 1080,
          frameIndex: 99,
          gopStartDecodeIndex: 0,
          targetTimestampUs: 0,
          codec: "avc1.42001e",
          demuxMs: 0,
          queueMs: 0,
          codecMs: 0,
          bitmapMs: 0,
          stats: makeFakeStats(),
        },
      } as MessageEvent<VideoDecodeWorkerResponse>);
      expect(orphanFrame.close).toHaveBeenCalledTimes(1);
    } finally {
      if (prevVideoFrame === undefined) {
        delete (globalThis as { VideoFrame?: unknown }).VideoFrame;
      } else {
        (globalThis as { VideoFrame?: unknown }).VideoFrame = prevVideoFrame;
      }
    }
  });
});
