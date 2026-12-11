import type { VideoChunkSamplesResponse } from "@/types";
import { ByteLru } from "./videoByteLru";
import { buildGopPlan, type PreciseFrameFallbackReason } from "./videoChunkDemux";
import {
  VideoGopDecoderSession,
  type VideoGopSessionIdentity,
  type VideoGopSessionStats,
} from "./videoGopDecoderSession";

export type VideoDecodeWorkerRequest =
  | {
      id: number;
      op: "decodeFrame" | "decodeVideoFrame";
      chunkKey: string;
      chunkBytes?: ArrayBuffer;
      expectedSha256?: string | null;
      expectedSizeBytes?: number | null;
      samples: VideoChunkSamplesResponse;
      targetFrameIndex: number;
      identity: Omit<VideoGopSessionIdentity, "gopStartDecodeIndex" | "configFingerprint">;
      identitySuffix: string;
      generation: number;
      allowReset?: boolean;
      outputFormat?: "bitmap" | "video-frame";
    }
  | {
      id: number;
      op: "decodeKeyframePreview";
      chunkKey: string;
      chunkBytes?: ArrayBuffer;
      samples: VideoChunkSamplesResponse;
      targetFrameIndex: number;
      previewWidth: number;
      requestGeneration: number;
    }
  | { id: number; op: "evictChunk"; chunkKey: string }
  | { id: number; op: "reset" }
  | { id: number; op: "clear" };

export type VideoDecodeWorkerResponse =
  | {
      id: number;
      ok: true;
      op: "decodeFrame";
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
      id: number;
      ok: true;
      op: "decodeVideoFrame";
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
      id: number;
      ok: true;
      op: "decodeKeyframePreview";
      bitmap: ImageBitmap;
      width: number;
      height: number;
      keyframeIndex: number;
    }
  | {
      id: number;
      ok: true;
      op: "ack";
    }
  | {
      id: number;
      ok: false;
      reason: PreciseFrameFallbackReason | "chunk_missing" | "stale_preview" | "preview_failed";
      error?: string;
    };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<VideoDecodeWorkerRequest>) => void) | null;
  postMessage(message: VideoDecodeWorkerResponse, transfer?: Transferable[]): void;
};

const WORKER_CHUNK_BUDGET_BYTES = 256 * 1024 * 1024;
const chunkCache = new ByteLru<string, ArrayBuffer>(WORKER_CHUNK_BUDGET_BYTES);
let activeSession: VideoGopDecoderSession | null = null;
let latestPreviewGeneration = 0;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function sameIdentity(a: VideoGopSessionIdentity, b: VideoGopSessionIdentity): boolean {
  return (
    a.taskId === b.taskId &&
    a.datasetItemId === b.datasetItemId &&
    a.chunkId === b.chunkId &&
    a.gopStartDecodeIndex === b.gopStartDecodeIndex &&
    a.configFingerprint === b.configFingerprint
  );
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function resolveChunkBytes(
  chunkKey: string,
  incoming?: ArrayBuffer,
  expectedSha256?: string | null,
  expectedSizeBytes?: number | null,
): Promise<ArrayBuffer | null> {
  if (incoming) {
    if (
      typeof expectedSizeBytes === "number" &&
      expectedSizeBytes > 0 &&
      incoming.byteLength !== expectedSizeBytes
    ) {
      return null;
    }
    if (expectedSha256 && typeof crypto !== "undefined" && crypto.subtle) {
      const actual = await sha256Hex(incoming);
      if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
        return null;
      }
    }
    chunkCache.set(chunkKey, { value: incoming, bytes: incoming.byteLength });
    return incoming;
  }
  return chunkCache.get(chunkKey) ?? null;
}

function closeVideoFrame(frame: VideoFrame): void {
  try {
    frame.close();
  } catch {
    return;
  }
}

function closeVideoDecoder(decoder: VideoDecoder | null): void {
  if (!decoder) return;
  try {
    if (decoder.state !== "closed") decoder.close();
  } catch {
    return;
  }
}

async function decodeSingleKeyframeBitmap(
  chunkBytes: ArrayBuffer,
  samples: VideoChunkSamplesResponse,
  targetFrameIndex: number,
  previewWidth: number,
): Promise<{ bitmap: ImageBitmap; width: number; height: number; keyframeIndex: number } | null> {
  const built = buildGopPlan(chunkBytes, samples, targetFrameIndex);
  if (!built.ok) return null;
  const keySample = built.plan.samples[0];
  if (!keySample) return null;
  if (typeof VideoDecoder === "undefined" || typeof createImageBitmap !== "function") {
    return null;
  }

  let outputFrame: VideoFrame | null = null;
  let decoderError: unknown = null;
  let decoder: VideoDecoder | null = null;

  try {
    const support = await VideoDecoder.isConfigSupported(built.plan.config);
    if (!support.supported) return null;

    decoder = new VideoDecoder({
      output: (frame) => {
        if (outputFrame) closeVideoFrame(outputFrame);
        outputFrame = frame;
      },
      error: (err) => {
        decoderError = err;
      },
    });
    decoder.configure(built.plan.config);
    decoder.decode(keySample.chunk);
    await decoder.flush();
    if (decoderError || !outputFrame) return null;

    const frame = outputFrame as VideoFrame;
    const aspect = frame.displayHeight > 0 ? frame.displayWidth / frame.displayHeight : 16 / 9;
    const resizeWidth = Math.max(64, Math.min(frame.displayWidth || previewWidth, previewWidth));
    const resizeHeight = Math.max(36, Math.round(resizeWidth / aspect));
    const bitmap = await createImageBitmap(frame, {
      resizeWidth,
      resizeHeight,
      resizeQuality: "low",
    });
    return {
      bitmap,
      width: bitmap.width || resizeWidth,
      height: bitmap.height || resizeHeight,
      keyframeIndex: keySample.frameIndex,
    };
  } catch {
    return null;
  } finally {
    if (outputFrame) closeVideoFrame(outputFrame);
    closeVideoDecoder(decoder);
  }
}

let serialQueue: Promise<void> = Promise.resolve();

workerScope.onmessage = (event: MessageEvent<VideoDecodeWorkerRequest>) => {
  const req = event.data;
  if (req.op === "decodeKeyframePreview") {
    latestPreviewGeneration = Math.max(latestPreviewGeneration, req.requestGeneration);
  }

  serialQueue = serialQueue.then(async () => {
    try {
      if (req.op === "evictChunk") {
        chunkCache.delete(req.chunkKey);
        workerScope.postMessage({ id: req.id, ok: true, op: "ack" });
        return;
      }

      if (req.op === "reset") {
        activeSession?.dispose();
        activeSession = null;
        workerScope.postMessage({ id: req.id, ok: true, op: "ack" });
        return;
      }

      if (req.op === "clear") {
        activeSession?.dispose();
        activeSession = null;
        chunkCache.clear();
        workerScope.postMessage({ id: req.id, ok: true, op: "ack" });
        return;
      }

      if (req.op === "decodeKeyframePreview") {
        if (req.requestGeneration < latestPreviewGeneration) {
          workerScope.postMessage({ id: req.id, ok: false, reason: "stale_preview" });
          return;
        }
        const chunkBytes = await resolveChunkBytes(req.chunkKey, req.chunkBytes);
        if (!chunkBytes) {
          workerScope.postMessage({ id: req.id, ok: false, reason: "chunk_missing" });
          return;
        }
        const decoded = await decodeSingleKeyframeBitmap(
          chunkBytes,
          req.samples,
          req.targetFrameIndex,
          req.previewWidth,
        );
        if (!decoded) {
          workerScope.postMessage({ id: req.id, ok: false, reason: "preview_failed" });
          return;
        }
        if (req.requestGeneration < latestPreviewGeneration) {
          decoded.bitmap.close();
          workerScope.postMessage({ id: req.id, ok: false, reason: "stale_preview" });
          return;
        }
        workerScope.postMessage(
          {
            id: req.id,
            ok: true,
            op: "decodeKeyframePreview",
            bitmap: decoded.bitmap,
            width: decoded.width,
            height: decoded.height,
            keyframeIndex: decoded.keyframeIndex,
          },
          [decoded.bitmap],
        );
        return;
      }

      const chunkBytes = await resolveChunkBytes(
        req.chunkKey,
        req.chunkBytes,
        req.expectedSha256,
        req.expectedSizeBytes,
      );
      if (!chunkBytes) {
        workerScope.postMessage({ id: req.id, ok: false, reason: "chunk_missing" });
        return;
      }

      const demuxStart = nowMs();
      const built = buildGopPlan(chunkBytes, req.samples, req.targetFrameIndex);
      const demuxMs = nowMs() - demuxStart;
      if (!built.ok) {
        workerScope.postMessage({ id: req.id, ok: false, reason: built.reason });
        return;
      }

      const plan = built.plan;
      const targetSample = plan.samples.find((s) => s.frameIndex === req.targetFrameIndex);
      if (!targetSample) {
        workerScope.postMessage({ id: req.id, ok: false, reason: "invalid_sample_range" });
        return;
      }

      const fullIdentity: VideoGopSessionIdentity = {
        taskId: req.identity.taskId,
        datasetItemId: req.identity.datasetItemId,
        chunkId: plan.chunkId,
        gopStartDecodeIndex: plan.gopStartDecodeIndex,
        configFingerprint: JSON.stringify([plan.configFingerprint, req.identitySuffix]),
      };

      if (!activeSession || !sameIdentity(activeSession.identity, fullIdentity)) {
        activeSession?.dispose();
        activeSession = new VideoGopDecoderSession({
          plan,
          identity: fullIdentity,
        });
      }

      const outcome = await activeSession.decode({
        frameIndex: req.targetFrameIndex,
        targetDecodeIndex: targetSample.decodeIndex,
        targetTimestampUs: targetSample.timestampUs,
        generation: req.generation,
        allowReset: req.allowReset,
      });

      if (!outcome.ok) {
        const mapped: PreciseFrameFallbackReason =
          outcome.reason === "codec_unsupported"
            ? "codec_unsupported"
            : outcome.reason === "stale_request"
              ? "stale_request"
              : "decode_failed";
        workerScope.postMessage({ id: req.id, ok: false, reason: mapped });
        return;
      }

      const width = outcome.frame.displayWidth || plan.config.codedWidth || 0;
      const height = outcome.frame.displayHeight || plan.config.codedHeight || 0;
      const wantVideoFrame = req.op === "decodeVideoFrame" || req.outputFormat === "video-frame";
      if (wantVideoFrame) {
        const stats = activeSession.getStats();
        try {
          workerScope.postMessage(
            {
              id: req.id,
              ok: true,
              op: "decodeVideoFrame",
              videoFrame: outcome.frame,
              width,
              height,
              frameIndex: req.targetFrameIndex,
              gopStartDecodeIndex: plan.gopStartDecodeIndex,
              targetTimestampUs: targetSample.timestampUs,
              codec: plan.config.codec ?? "",
              demuxMs,
              queueMs: stats.lastQueueMs,
              codecMs: stats.lastCodecMs,
              bitmapMs: 0,
              stats,
            },
            [outcome.frame as unknown as Transferable],
          );
        } catch (postError) {
          closeVideoFrame(outcome.frame);
          throw postError;
        }
        return;
      }

      const bitmapStart = nowMs();
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(outcome.frame);
      } finally {
        closeVideoFrame(outcome.frame);
      }
      const bitmapMs = nowMs() - bitmapStart;
      const stats = activeSession.getStats();

      workerScope.postMessage(
        {
          id: req.id,
          ok: true,
          op: "decodeFrame",
          bitmap,
          width: bitmap.width || width,
          height: bitmap.height || height,
          frameIndex: req.targetFrameIndex,
          gopStartDecodeIndex: plan.gopStartDecodeIndex,
          targetTimestampUs: targetSample.timestampUs,
          codec: plan.config.codec ?? "",
          demuxMs,
          queueMs: stats.lastQueueMs,
          codecMs: stats.lastCodecMs,
          bitmapMs,
          stats,
        },
        [bitmap],
      );
    } catch (error) {
      workerScope.postMessage({
        id: req.id,
        ok: false,
        reason: "decode_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
};
