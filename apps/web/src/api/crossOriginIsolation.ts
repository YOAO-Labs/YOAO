export type BufferTransferMode = "shared-array-buffer" | "transferable";

export interface CrossOriginIsolationCapabilities {
  readonly crossOriginIsolated: boolean;
  readonly hasSharedArrayBuffer: boolean;
  readonly hasAtomics: boolean;
  readonly sharedArrayBufferAvailable: boolean;
  readonly preferredTransferMode: BufferTransferMode;
}

export interface CrossOriginIsolationScope {
  readonly crossOriginIsolated?: unknown;
  readonly SharedArrayBuffer?: unknown;
  readonly Atomics?: unknown;
}

function isSharedArrayBufferConstructible(candidate: unknown): boolean {
  if (typeof candidate !== "function") return false;
  try {
    const Constructor = candidate as new (byteLength: number) => SharedArrayBuffer;
    const sample = new Constructor(4);
    return sample.byteLength === 4;
  } catch {
    return false;
  }
}

function isAtomicsUsable(candidate: unknown): boolean {
  if (typeof candidate !== "object" || candidate === null) return false;
  const record = candidate as Record<string, unknown>;
  return (
    typeof record.load === "function" &&
    typeof record.store === "function" &&
    typeof record.compareExchange === "function"
  );
}

export function probeCrossOriginIsolation(
  scope: CrossOriginIsolationScope = globalThis,
): CrossOriginIsolationCapabilities {
  const crossOriginIsolated = scope.crossOriginIsolated === true;
  const hasSharedArrayBuffer = isSharedArrayBufferConstructible(scope.SharedArrayBuffer);
  const hasAtomics = isAtomicsUsable(scope.Atomics);
  const sharedArrayBufferAvailable = crossOriginIsolated && hasSharedArrayBuffer && hasAtomics;
  return {
    crossOriginIsolated,
    hasSharedArrayBuffer,
    hasAtomics,
    sharedArrayBufferAvailable,
    preferredTransferMode: sharedArrayBufferAvailable ? "shared-array-buffer" : "transferable",
  };
}

export function canUseSharedArrayBuffer(scope: CrossOriginIsolationScope = globalThis): boolean {
  return probeCrossOriginIsolation(scope).sharedArrayBufferAvailable;
}

export function resolveBufferTransferMode(
  scope: CrossOriginIsolationScope = globalThis,
): BufferTransferMode {
  return probeCrossOriginIsolation(scope).preferredTransferMode;
}
