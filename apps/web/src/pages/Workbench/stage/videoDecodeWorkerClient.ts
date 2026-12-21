import type { VideoChunkSamplesResponse } from "@/types";
import type { PreciseFrameFallbackReason } from "./videoChunkDemux";
import type { VideoGopSessionIdentity, VideoGopSessionStats } from "./videoGopDecoderSession";
import type {
  VideoDecodeDirectRenderTarget,
  VideoDecodeWorkerRequest,
  VideoDecodeWorkerResponse,
} from "./videoDecode.worker";

export interface VideoWorkerLike {
  onmessage: ((event: MessageEvent<VideoDecodeWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: VideoDecodeWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface VideoWorkerDecodeFrameRequest {
  chunkKey: string;
  chunkBytes: ArrayBuffer;
  expectedSha256?: string | null;
  expectedSizeBytes?: number | null;
  samples: VideoChunkSamplesResponse;
  targetFrameIndex: number;
  identity: Omit<VideoGopSessionIdentity, "gopStartDecodeIndex" | "configFingerprint">;
  identitySuffix: string;
  generation: number;
  allowReset?: boolean;
  signal?: AbortSignal;
}

export type VideoWorkerDecodeFrameOutcome =
  | {
      ok: true;
      bitmap: ImageBitmap;
      width: number;
      height: number;
      frameIndex: number;
      gopStartDecodeIndex: number;
      targetTimestampUs: number;
      codec: string;
      demuxMs: number;
      queueMs: number | null;
      codecMs: number | null;
      bitmapMs: number;
      stats: VideoGopSessionStats;
    }
  | {
      ok: false;
      reason: PreciseFrameFallbackReason | "worker_unavailable";
    };

export type VideoWorkerDecodeVideoFrameOutcome =
  | {
      ok: true;
      videoFrame: VideoFrame;
      width: number;
      height: number;
      frameIndex: number;
      gopStartDecodeIndex: number;
      targetTimestampUs: number;
      codec: string;
      demuxMs: number;
      queueMs: number | null;
      codecMs: number | null;
      bitmapMs: number;
      stats: VideoGopSessionStats;
    }
  | {
      ok: false;
      reason: PreciseFrameFallbackReason | "worker_unavailable";
    };

export type VideoWorkerDecodeVideoFrameDirectOutcome =
  | {
      ok: true;
      channelId: string;
      presentationGeneration: number;
      width: number;
      height: number;
      frameIndex: number;
      gopStartDecodeIndex: number;
      targetTimestampUs: number;
      codec: string;
      demuxMs: number;
      queueMs: number | null;
      codecMs: number | null;
      bitmapMs: number;
      stats: VideoGopSessionStats;
    }
  | {
      ok: false;
      reason: PreciseFrameFallbackReason | "worker_unavailable";
    };

export type VideoWorkerKeyframePreviewOutcome =
  | {
      ok: true;
      bitmap: ImageBitmap;
      width: number;
      height: number;
      keyframeIndex: number;
    }
  | {
      ok: false;
      reason: "worker_unavailable" | "stale_preview" | "preview_failed";
    };

interface PendingEntry {
  resolve: (response: VideoDecodeWorkerResponse | null) => void;
  cancelled: boolean;
}

function closeBitmapSafely(bitmap: ImageBitmap | undefined): void {
  if (!bitmap) return;
  try {
    bitmap.close();
  } catch {
    return;
  }
}

function closeVideoFrameSafely(frame: VideoFrame | undefined): void {
  if (!frame) return;
  try {
    frame.close();
  } catch {
    return;
  }
}

function releaseTransferredResponseMedia(res: VideoDecodeWorkerResponse): void {
  if (!res.ok) return;
  if (res.op === "decodeFrame" || res.op === "decodeKeyframePreview") {
    closeBitmapSafely(res.bitmap);
  } else if (res.op === "decodeVideoFrame") {
    closeVideoFrameSafely(res.videoFrame);
  }
}

export function canUseVideoDecodeWorker(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof (globalThis as { VideoDecoder?: unknown }).VideoDecoder === "function" &&
    typeof globalThis.createImageBitmap === "function" &&
    !(typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  );
}

export class VideoDecodeWorkerClient {
  private worker: VideoWorkerLike | null = null;
  private failed = false;
  private disposed = false;
  private nextId = 1;
  private previewGeneration = 0;
  private readonly knownChunks = new Set<string>();
  private readonly attachedRenderChannels = new Set<string>();
  private readonly pending = new Map<number, PendingEntry>();

  constructor(private readonly createWorker?: () => VideoWorkerLike) {}

  get available(): boolean {
    if (this.disposed || this.failed) return false;
    return this.createWorker ? true : canUseVideoDecodeWorker();
  }

  private ensureWorker(): VideoWorkerLike | null {
    if (!this.available) return null;
    if (this.worker) return this.worker;
    try {
      const worker: VideoWorkerLike = this.createWorker
        ? this.createWorker()
        : new Worker(new URL("./videoDecode.worker.ts", import.meta.url), {
            type: "module",
          });
      worker.onmessage = (event: MessageEvent<VideoDecodeWorkerResponse>) => {
        const res = event.data;
        const entry = this.pending.get(res.id);
        if (!entry) {
          releaseTransferredResponseMedia(res);
          return;
        }
        this.pending.delete(res.id);
        if (entry.cancelled || this.disposed) {
          releaseTransferredResponseMedia(res);
          entry.resolve(null);
          return;
        }
        entry.resolve(res);
      };
      worker.onerror = () => {
        this.failWorker();
      };
      this.worker = worker;
      return worker;
    } catch {
      this.failed = true;
      return null;
    }
  }

  private failWorker(): void {
    this.failed = true;
    this.knownChunks.clear();
    this.attachedRenderChannels.clear();
    const w = this.worker;
    this.worker = null;
    try {
      w?.terminate();
    } catch {
      void 0;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.resolve(null);
    }
  }

  private send(
    request: VideoDecodeWorkerRequest,
    transfer: Transferable[] = [],
    signal?: AbortSignal,
  ): Promise<VideoDecodeWorkerResponse | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const worker = this.ensureWorker();
    if (!worker) return Promise.resolve(null);

    return new Promise((resolve) => {
      const entry: PendingEntry = { resolve, cancelled: false };
      this.pending.set(request.id, entry);
      const onAbort = () => {
        entry.cancelled = true;
        resolve(null);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const origResolve = entry.resolve;
      entry.resolve = (res) => {
        signal?.removeEventListener("abort", onAbort);
        origResolve(res);
      };
      try {
        worker.postMessage(request, transfer);
      } catch {
        this.pending.delete(request.id);
        signal?.removeEventListener("abort", onAbort);
        this.failWorker();
        resolve(null);
      }
    });
  }

  async decodeFrame(req: VideoWorkerDecodeFrameRequest): Promise<VideoWorkerDecodeFrameOutcome> {
    if (!this.available) return { ok: false, reason: "worker_unavailable" };

    const sendWithBytes = async (
      attachBytes: boolean,
    ): Promise<VideoDecodeWorkerResponse | null> => {
      const id = this.nextId++;
      let copy: ArrayBuffer | undefined;
      const transfer: Transferable[] = [];
      if (attachBytes) {
        copy = req.chunkBytes.slice(0);
        transfer.push(copy);
      }
      return this.send(
        {
          id,
          op: "decodeFrame",
          chunkKey: req.chunkKey,
          ...(copy ? { chunkBytes: copy } : {}),
          expectedSha256: req.expectedSha256,
          expectedSizeBytes: req.expectedSizeBytes,
          samples: req.samples,
          targetFrameIndex: req.targetFrameIndex,
          identity: req.identity,
          identitySuffix: req.identitySuffix,
          generation: req.generation,
          allowReset: req.allowReset,
        },
        transfer,
        req.signal,
      );
    };

    const alreadySent = this.knownChunks.has(req.chunkKey);
    let response = await sendWithBytes(!alreadySent);
    if (response && !response.ok && response.reason === "chunk_missing") {
      this.knownChunks.delete(req.chunkKey);
      response = await sendWithBytes(true);
    }

    if (!response) {
      if (req.signal?.aborted) return { ok: false, reason: "stale_request" };
      return { ok: false, reason: "worker_unavailable" };
    }
    if (req.signal?.aborted || this.disposed) {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "stale_request" };
    }
    if (!response.ok) {
      if (response.reason === "chunk_missing") {
        this.knownChunks.delete(req.chunkKey);
        return { ok: false, reason: "decode_failed" };
      }
      if (response.reason === "stale_preview" || response.reason === "preview_failed") {
        return { ok: false, reason: "decode_failed" };
      }
      return { ok: false, reason: response.reason };
    }
    if (response.op !== "decodeFrame") {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "decode_failed" };
    }
    this.knownChunks.add(req.chunkKey);
    return {
      ok: true,
      bitmap: response.bitmap,
      width: response.width,
      height: response.height,
      frameIndex: response.frameIndex,
      gopStartDecodeIndex: response.gopStartDecodeIndex,
      targetTimestampUs: response.targetTimestampUs,
      codec: response.codec,
      demuxMs: response.demuxMs,
      queueMs: response.queueMs,
      codecMs: response.codecMs,
      bitmapMs: response.bitmapMs,
      stats: response.stats,
    };
  }

  async decodeVideoFrame(
    req: VideoWorkerDecodeFrameRequest,
  ): Promise<VideoWorkerDecodeVideoFrameOutcome> {
    if (!this.available || typeof globalThis.VideoFrame !== "function") {
      return { ok: false, reason: "worker_unavailable" };
    }

    const sendWithBytes = async (
      attachBytes: boolean,
    ): Promise<VideoDecodeWorkerResponse | null> => {
      const id = this.nextId++;
      let copy: ArrayBuffer | undefined;
      const transfer: Transferable[] = [];
      if (attachBytes) {
        copy = req.chunkBytes.slice(0);
        transfer.push(copy);
      }
      return this.send(
        {
          id,
          op: "decodeVideoFrame",
          outputFormat: "video-frame",
          chunkKey: req.chunkKey,
          ...(copy ? { chunkBytes: copy } : {}),
          expectedSha256: req.expectedSha256,
          expectedSizeBytes: req.expectedSizeBytes,
          samples: req.samples,
          targetFrameIndex: req.targetFrameIndex,
          identity: req.identity,
          identitySuffix: req.identitySuffix,
          generation: req.generation,
          allowReset: req.allowReset,
        },
        transfer,
        req.signal,
      );
    };

    const alreadySent = this.knownChunks.has(req.chunkKey);
    let response = await sendWithBytes(!alreadySent);
    if (response && !response.ok && response.reason === "chunk_missing") {
      this.knownChunks.delete(req.chunkKey);
      response = await sendWithBytes(true);
    }

    if (!response) {
      if (req.signal?.aborted) return { ok: false, reason: "stale_request" };
      return { ok: false, reason: "worker_unavailable" };
    }
    if (req.signal?.aborted || this.disposed) {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "stale_request" };
    }
    if (!response.ok) {
      if (response.reason === "chunk_missing") {
        this.knownChunks.delete(req.chunkKey);
        return { ok: false, reason: "decode_failed" };
      }
      if (response.reason === "stale_preview" || response.reason === "preview_failed") {
        return { ok: false, reason: "decode_failed" };
      }
      return { ok: false, reason: response.reason };
    }
    if (response.op !== "decodeVideoFrame") {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "decode_failed" };
    }
    this.knownChunks.add(req.chunkKey);
    return {
      ok: true,
      videoFrame: response.videoFrame,
      width: response.width,
      height: response.height,
      frameIndex: response.frameIndex,
      gopStartDecodeIndex: response.gopStartDecodeIndex,
      targetTimestampUs: response.targetTimestampUs,
      codec: response.codec,
      demuxMs: response.demuxMs,
      queueMs: response.queueMs,
      codecMs: response.codecMs,
      bitmapMs: response.bitmapMs,
      stats: response.stats,
    };
  }

  hasAttachedRenderPort(channelId: string): boolean {
    return this.attachedRenderChannels.has(channelId);
  }

  async attachRenderPort(channelId: string, port: MessagePort): Promise<boolean> {
    if (!this.available) {
      try {
        port.close();
      } catch {
        void 0;
      }
      return false;
    }
    const id = this.nextId++;
    const response = await this.send({ id, op: "attachRenderPort", channelId, port }, [port]);
    if (!response || !response.ok) {
      return false;
    }
    this.attachedRenderChannels.add(channelId);
    return true;
  }

  detachRenderPort(channelId: string): void {
    this.attachedRenderChannels.delete(channelId);
    if (!this.worker || this.disposed || this.failed) return;
    const id = this.nextId++;
    void this.send({ id, op: "detachRenderPort", channelId });
  }

  cancelRenderTarget(channelId: string, sourceIdentity: string, generation: number): void {
    if (!this.worker || this.disposed || this.failed) return;
    if (!this.attachedRenderChannels.has(channelId)) return;
    const id = this.nextId++;
    void this.send({ id, op: "cancelRenderTarget", channelId, sourceIdentity, generation });
  }

  async decodeVideoFrameToRenderPort(
    req: VideoWorkerDecodeFrameRequest & {
      readonly directRenderTarget: VideoDecodeDirectRenderTarget;
    },
  ): Promise<VideoWorkerDecodeVideoFrameDirectOutcome> {
    if (
      !this.available ||
      typeof globalThis.VideoFrame !== "function" ||
      !this.attachedRenderChannels.has(req.directRenderTarget.channelId)
    ) {
      return { ok: false, reason: "worker_unavailable" };
    }

    const sendWithBytes = async (
      attachBytes: boolean,
    ): Promise<VideoDecodeWorkerResponse | null> => {
      const id = this.nextId++;
      let copy: ArrayBuffer | undefined;
      const transfer: Transferable[] = [];
      if (attachBytes) {
        copy = req.chunkBytes.slice(0);
        transfer.push(copy);
      }
      return this.send(
        {
          id,
          op: "decodeVideoFrame",
          outputFormat: "video-frame",
          directRenderTarget: req.directRenderTarget,
          chunkKey: req.chunkKey,
          ...(copy ? { chunkBytes: copy } : {}),
          expectedSha256: req.expectedSha256,
          expectedSizeBytes: req.expectedSizeBytes,
          samples: req.samples,
          targetFrameIndex: req.targetFrameIndex,
          identity: req.identity,
          identitySuffix: req.identitySuffix,
          generation: req.generation,
          allowReset: req.allowReset,
        },
        transfer,
        req.signal,
      );
    };

    const alreadySent = this.knownChunks.has(req.chunkKey);
    let response = await sendWithBytes(!alreadySent);
    if (response && !response.ok && response.reason === "chunk_missing") {
      this.knownChunks.delete(req.chunkKey);
      response = await sendWithBytes(true);
    }

    if (!response) {
      if (req.signal?.aborted) return { ok: false, reason: "stale_request" };
      return { ok: false, reason: "worker_unavailable" };
    }
    if (req.signal?.aborted || this.disposed) {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "stale_request" };
    }
    if (!response.ok) {
      if (response.reason === "chunk_missing") {
        this.knownChunks.delete(req.chunkKey);
        return { ok: false, reason: "decode_failed" };
      }
      if (response.reason === "stale_preview" || response.reason === "preview_failed") {
        return { ok: false, reason: "decode_failed" };
      }
      return { ok: false, reason: response.reason };
    }
    if (response.op !== "decodeVideoFrameDirect") {
      releaseTransferredResponseMedia(response);
      return { ok: false, reason: "decode_failed" };
    }
    this.knownChunks.add(req.chunkKey);
    return {
      ok: true,
      channelId: response.channelId,
      presentationGeneration: response.presentationGeneration,
      width: response.width,
      height: response.height,
      frameIndex: response.frameIndex,
      gopStartDecodeIndex: response.gopStartDecodeIndex,
      targetTimestampUs: response.targetTimestampUs,
      codec: response.codec,
      demuxMs: response.demuxMs,
      queueMs: response.queueMs,
      codecMs: response.codecMs,
      bitmapMs: response.bitmapMs,
      stats: response.stats,
    };
  }

  async decodeKeyframePreview(args: {
    chunkKey: string;
    chunkBytes: ArrayBuffer;
    samples: VideoChunkSamplesResponse;
    targetFrameIndex: number;
    previewWidth?: number;
    signal?: AbortSignal;
  }): Promise<VideoWorkerKeyframePreviewOutcome> {
    if (!this.available) return { ok: false, reason: "worker_unavailable" };
    const requestGeneration = ++this.previewGeneration;

    const invoke = async (attachBytes: boolean): Promise<VideoDecodeWorkerResponse | null> => {
      const id = this.nextId++;
      let copy: ArrayBuffer | undefined;
      const transfer: Transferable[] = [];
      if (attachBytes) {
        copy = args.chunkBytes.slice(0);
        transfer.push(copy);
      }
      return this.send(
        {
          id,
          op: "decodeKeyframePreview",
          chunkKey: args.chunkKey,
          ...(copy ? { chunkBytes: copy } : {}),
          samples: args.samples,
          targetFrameIndex: args.targetFrameIndex,
          previewWidth: args.previewWidth ?? 320,
          requestGeneration,
        },
        transfer,
        args.signal,
      );
    };

    const alreadySent = this.knownChunks.has(args.chunkKey);
    let response = await invoke(!alreadySent);
    if (response && !response.ok && response.reason === "chunk_missing") {
      this.knownChunks.delete(args.chunkKey);
      response = await invoke(true);
    }

    if (!response) {
      if (args.signal?.aborted) return { ok: false, reason: "stale_preview" };
      return { ok: false, reason: "worker_unavailable" };
    }
    if (!response.ok) {
      return {
        ok: false,
        reason: response.reason === "stale_preview" ? "stale_preview" : "preview_failed",
      };
    }
    if (response.op !== "decodeKeyframePreview") {
      return { ok: false, reason: "preview_failed" };
    }
    this.knownChunks.add(args.chunkKey);
    return {
      ok: true,
      bitmap: response.bitmap,
      width: response.width,
      height: response.height,
      keyframeIndex: response.keyframeIndex,
    };
  }

  reset(): void {
    if (!this.worker || this.disposed || this.failed) return;
    const id = this.nextId++;
    void this.send({ id, op: "reset" });
  }

  clear(): void {
    this.knownChunks.clear();
    this.attachedRenderChannels.clear();
    if (!this.worker || this.disposed || this.failed) return;
    const id = this.nextId++;
    void this.send({ id, op: "clear" });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.knownChunks.clear();
    this.attachedRenderChannels.clear();
    const w = this.worker;
    this.worker = null;
    try {
      w?.terminate();
    } catch {
      void 0;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cancelled = true;
      entry.resolve(null);
    }
  }
}
