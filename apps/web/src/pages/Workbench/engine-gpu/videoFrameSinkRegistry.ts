export interface DirectVideoFrameGpuPayload {
  readonly frameIndex: number;
  readonly videoFrame: VideoFrame;
  readonly width: number;
  readonly height: number;
}

export type DirectVideoFrameGpuIngestFn = (payload: DirectVideoFrameGpuPayload) => boolean;

const activeSinks = new Map<string, DirectVideoFrameGpuIngestFn>();

export function registerVideoFrameGpuSink(
  scopeKey: string,
  ingest: DirectVideoFrameGpuIngestFn,
): () => void {
  activeSinks.set(scopeKey, ingest);
  return () => {
    if (activeSinks.get(scopeKey) === ingest) {
      activeSinks.delete(scopeKey);
    }
  };
}

export function hasVideoFrameGpuSink(scopeKey: string | null | undefined): boolean {
  if (!scopeKey) return false;
  return activeSinks.has(scopeKey);
}

export function ingestVideoFrameIntoGpuSink(
  scopeKey: string | null | undefined,
  payload: DirectVideoFrameGpuPayload,
): boolean {
  if (!scopeKey) return false;
  const sink = activeSinks.get(scopeKey);
  if (!sink) return false;
  try {
    return sink(payload);
  } catch {
    return false;
  }
}

export function clearVideoFrameGpuSinksForTesting(): void {
  activeSinks.clear();
}
