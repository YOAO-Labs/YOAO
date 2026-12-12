import { closeVideoFrameDeterministically } from "./videoExternalPipeline";

export interface DirectVideoFrameGpuPayload {
  readonly frameIndex: number;
  readonly videoFrame: VideoFrame;
  readonly width: number;
  readonly height: number;
}

export type DirectVideoFrameGpuIngestFn = (
  payload: DirectVideoFrameGpuPayload,
  frameToken: number,
) => boolean;

export interface VideoFrameGpuResidency {
  readonly frameToken: number;
  readonly isCurrent: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly invalidate: () => void;
}

interface VideoFrameGpuSink {
  ingest(payload: DirectVideoFrameGpuPayload): VideoFrameGpuResidency | null;
  invalidateFrame(): void;
}

const activeSinks = new Map<string, VideoFrameGpuSink>();
let nextFrameToken = 0;

export function registerVideoFrameGpuSink(
  scopeKey: string,
  ingest: DirectVideoFrameGpuIngestFn,
  onFrameClosed?: () => void,
): () => void {
  let resident: VideoFrameGpuResidency | null = null;
  const sink: VideoFrameGpuSink = {
    ingest(payload) {
      try {
        if (activeSinks.get(scopeKey) !== sink) return null;
        resident?.invalidate();
        const frameToken = ++nextFrameToken;
        if (!ingest(payload, frameToken) || activeSinks.get(scopeKey) !== sink) return null;
        const listeners = new Set<() => void>();
        const frame: VideoFrameGpuResidency = {
          frameToken,
          isCurrent: () => resident === frame,
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          invalidate: () => {
            if (resident !== frame) return;
            resident = null;
            listeners.forEach((listener) => listener());
            listeners.clear();
          },
        };
        resident = frame;
        return frame;
      } catch {
        return null;
      } finally {
        if (closeVideoFrameDeterministically(payload.videoFrame)) onFrameClosed?.();
      }
    },
    invalidateFrame() {
      resident?.invalidate();
    },
  };
  const previous = activeSinks.get(scopeKey);
  activeSinks.set(scopeKey, sink);
  previous?.invalidateFrame();
  return () => {
    if (activeSinks.get(scopeKey) === sink) activeSinks.delete(scopeKey);
    sink.invalidateFrame();
  };
}

export function getVideoFrameGpuSink(
  scopeKey: string | null | undefined,
): VideoFrameGpuSink | undefined {
  return scopeKey ? activeSinks.get(scopeKey) : undefined;
}

export function hasVideoFrameGpuSink(scopeKey: string | null | undefined): boolean {
  return Boolean(getVideoFrameGpuSink(scopeKey));
}

export function ingestVideoFrameIntoGpuSink(
  scopeKey: string | null | undefined,
  payload: DirectVideoFrameGpuPayload,
): boolean {
  return Boolean(getVideoFrameGpuSink(scopeKey)?.ingest(payload));
}

export function clearVideoFrameGpuSinksForTesting(): void {
  for (const sink of activeSinks.values()) sink.invalidateFrame();
  activeSinks.clear();
}
