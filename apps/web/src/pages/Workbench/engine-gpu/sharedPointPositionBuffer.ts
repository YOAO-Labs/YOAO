import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE } from "./schemas";

export const SHARED_POINT_POSITION_FLOATS_PER_POINT = 4;
export const SHARED_POINT_POSITION_BYTES_PER_POINT = 16;

const CAPACITY_ALIGNMENT_POINTS = 4096;
const PACK_STAGING_CHUNK_POINTS = 262_144;

export type SharedPointPositionSourceKind = "pcd" | "octree" | "raw";

export interface SharedPointPositionSnapshot {
  readonly resourceId: symbol;
  readonly sessionGeneration: number;
  readonly generation: number;
  readonly sceneGeneration: number;
  readonly pointVersion: number;
  readonly sourceKind: SharedPointPositionSourceKind;
  readonly sourceKey: string;
  readonly sourceIdentity: string;
  readonly activeNodeIds: readonly string[];
  readonly pointIndexStride: number;
  readonly buffer: GPUBuffer;
  readonly device: GPUDevice;
  readonly pointCount: number;
  readonly capacityPoints: number;
  readonly byteLength: number;
  readonly uploadCount: number;
}

export interface SharedPointPositionUploadOptions {
  readonly sourceKind: SharedPointPositionSourceKind;
  readonly sourceKey: string;
  readonly sourceIdentity?: string;
  readonly sceneGeneration?: number;
  readonly pointVersion?: number;
  readonly activeNodeIds?: readonly string[];
  readonly pointIndexStride?: number;
  readonly pointCount?: number;
  readonly minCapacityPoints?: number;
}

export interface SharedPointPositionBufferOptions {
  readonly label?: string;
}

export interface ThreeWebGpuBackendLike {
  readonly isWebGPUBackend?: boolean;
  readonly device?: GPUDevice;
  get(object: object): { buffer?: GPUBuffer };
  delete?(object: object): void;
}

export function packXyzPositionsToVec4(
  positionsXyz: Float32Array,
  pointCount = Math.floor(positionsXyz.length / 3),
  target?: Float32Array,
): Float32Array {
  const safeCount = Math.max(0, Math.min(pointCount, Math.floor(positionsXyz.length / 3)));
  const neededFloats = safeCount * SHARED_POINT_POSITION_FLOATS_PER_POINT;
  const out = target && target.length >= neededFloats ? target : new Float32Array(neededFloats);
  for (let i = 0; i < safeCount; i += 1) {
    const src = i * 3;
    const dst = i * 4;
    out[dst] = positionsXyz[src];
    out[dst + 1] = positionsXyz[src + 1];
    out[dst + 2] = positionsXyz[src + 2];
    out[dst + 3] = 1;
  }
  return out.length === neededFloats ? out : out.subarray(0, neededFloats);
}

export function unpackVec4PositionsToXyz(
  positionsVec4: Float32Array,
  pointCount = Math.floor(positionsVec4.length / 4),
  target?: Float32Array,
): Float32Array {
  const safeCount = Math.max(0, Math.min(pointCount, Math.floor(positionsVec4.length / 4)));
  const neededFloats = safeCount * 3;
  const out = target && target.length >= neededFloats ? target : new Float32Array(neededFloats);
  for (let i = 0; i < safeCount; i += 1) {
    const src = i * 4;
    const dst = i * 3;
    out[dst] = positionsVec4[src];
    out[dst + 1] = positionsVec4[src + 1];
    out[dst + 2] = positionsVec4[src + 2];
  }
  return out.length === neededFloats ? out : out.subarray(0, neededFloats);
}

export function getThreeWebGpuBackend(renderer: unknown): ThreeWebGpuBackendLike | null {
  if (!renderer || typeof renderer !== "object" || !("backend" in renderer)) return null;
  const backend = (renderer as { backend?: unknown }).backend;
  if (!backend || typeof backend !== "object") return null;
  const candidate = backend as Partial<ThreeWebGpuBackendLike>;
  if (candidate.isWebGPUBackend !== true || typeof candidate.get !== "function") return null;
  return candidate as ThreeWebGpuBackendLike;
}

export function attachSharedPointBufferToThreeAttribute(
  renderer: unknown,
  attribute: object,
  snapshot: Pick<SharedPointPositionSnapshot, "buffer" | "device">,
): boolean {
  const backend = getThreeWebGpuBackend(renderer);
  if (!backend) return false;
  if (backend.device && backend.device !== snapshot.device) return false;
  const data = backend.get(attribute);
  data.buffer = snapshot.buffer;
  return true;
}

export function detachSharedPointBufferFromThreeAttribute(
  renderer: unknown,
  attribute: object,
): void {
  const backend = getThreeWebGpuBackend(renderer);
  if (!backend) return;
  if (typeof backend.delete === "function") {
    backend.delete(attribute);
    return;
  }
  const data = backend.get(attribute);
  delete data.buffer;
}

export function getThreeAttributeGpuBuffer(renderer: unknown, attribute: object): GPUBuffer | null {
  const backend = getThreeWebGpuBackend(renderer);
  if (!backend) return null;
  return backend.get(attribute).buffer ?? null;
}

function alignPointCapacity(
  neededPoints: number,
  minCapacityPoints: number | undefined,
  maxPoints: number,
): number {
  const requested = Math.max(neededPoints, minCapacityPoints ?? 0);
  const aligned =
    Math.ceil(Math.max(1, requested) / CAPACITY_ALIGNMENT_POINTS) * CAPACITY_ALIGNMENT_POINTS;
  return Math.min(maxPoints, Math.max(neededPoints, aligned));
}

export class SharedPointPositionBuffer {
  readonly resourceId = Symbol("shared-point-positions");
  readonly session: WorkbenchGpuReadySession;

  private readonly label: string;
  private readonly budgetHandle: ReturnType<WorkbenchGpuRuntime["registerBuffers"]>;
  private buffer: GPUBuffer | null = null;
  private capacityPoints = 0;
  private byteLength = 0;
  private pointCount = 0;
  private generation = 0;
  private sceneGeneration = 0;
  private pointVersion = 0;
  private uploadCount = 0;
  private sourceKind: SharedPointPositionSourceKind = "raw";
  private sourceKey = "";
  private sourceIdentity = "";
  private activeNodeIds: readonly string[] = [];
  private pointIndexStride = 1;
  private stagingChunk: Float32Array | null = null;
  private disposed = false;
  private invalidated = false;

  constructor(
    runtime: WorkbenchGpuRuntime,
    session: WorkbenchGpuReadySession,
    options?: SharedPointPositionBufferOptions,
  ) {
    this.session = session;
    this.label = options?.label ?? "pointcloud-shared-positions-vec4";
    this.budgetHandle = runtime.registerBuffers("point-cloud", session.domain, session.generation);
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  isInvalidated(): boolean {
    return this.invalidated;
  }

  getBuffer(): GPUBuffer | null {
    return this.disposed || this.invalidated ? null : this.buffer;
  }

  getGeneration(): number {
    return this.generation;
  }

  getUploadCount(): number {
    return this.uploadCount;
  }

  getPointCount(): number {
    return this.disposed || this.invalidated ? 0 : this.pointCount;
  }

  getCapacityPoints(): number {
    return this.disposed || this.invalidated ? 0 : this.capacityPoints;
  }

  getAllocatedBytes(): number {
    return this.disposed || this.invalidated ? 0 : this.byteLength;
  }

  getSnapshot(): SharedPointPositionSnapshot | null {
    if (this.disposed || this.invalidated || !this.buffer || this.pointCount <= 0) return null;
    return {
      resourceId: this.resourceId,
      sessionGeneration: this.session.generation,
      generation: this.generation,
      sceneGeneration: this.sceneGeneration,
      pointVersion: this.pointVersion,
      sourceKind: this.sourceKind,
      sourceKey: this.sourceKey,
      sourceIdentity: this.sourceIdentity,
      activeNodeIds: this.activeNodeIds,
      pointIndexStride: this.pointIndexStride,
      buffer: this.buffer,
      device: this.session.device,
      pointCount: this.pointCount,
      capacityPoints: this.capacityPoints,
      byteLength: this.byteLength,
      uploadCount: this.uploadCount,
    };
  }

  private ensureCapacity(neededPoints: number, minCapacityPoints?: number): boolean {
    const { device } = this.session;
    const maxStorage = device.limits?.maxStorageBufferBindingSize ?? 134_217_728;
    const maxBuffer = device.limits?.maxBufferSize ?? 268_435_456;
    const maxBytes = Math.min(maxStorage, maxBuffer);
    const maxPoints = Math.floor(maxBytes / SHARED_POINT_POSITION_BYTES_PER_POINT);
    if (neededPoints > maxPoints) return false;
    if (this.buffer && this.capacityPoints >= neededPoints) return true;

    this.buffer?.destroy();
    const nextCapacity = alignPointCapacity(neededPoints, minCapacityPoints, maxPoints);
    const nextBytes = nextCapacity * SHARED_POINT_POSITION_BYTES_PER_POINT;
    this.buffer = device.createBuffer({
      label: this.label,
      size: nextBytes,
      usage:
        GPU_BUFFER_USAGE.STORAGE |
        GPU_BUFFER_USAGE.VERTEX |
        GPU_BUFFER_USAGE.COPY_SRC |
        GPU_BUFFER_USAGE.COPY_DST,
    });
    this.capacityPoints = nextCapacity;
    this.byteLength = nextBytes;
    this.budgetHandle.sync({
      kind: "point-cloud",
      bytes: nextBytes,
      nodes: 0,
      points: 0,
    });
    return true;
  }

  uploadFromXyz(
    positionsXyz: Float32Array,
    options: SharedPointPositionUploadOptions,
  ): SharedPointPositionSnapshot | null {
    if (this.disposed || this.invalidated) return null;
    const pointCount = Math.max(
      0,
      Math.min(
        options.pointCount ?? Math.floor(positionsXyz.length / 3),
        Math.floor(positionsXyz.length / 3),
      ),
    );
    if (pointCount <= 0) {
      this.clear();
      return null;
    }
    if (!this.ensureCapacity(pointCount, options.minCapacityPoints) || !this.buffer) {
      return null;
    }

    const chunkPoints = Math.min(pointCount, PACK_STAGING_CHUNK_POINTS);
    const neededChunkFloats = chunkPoints * SHARED_POINT_POSITION_FLOATS_PER_POINT;
    if (!this.stagingChunk || this.stagingChunk.length < neededChunkFloats) {
      this.stagingChunk = new Float32Array(neededChunkFloats);
    }

    const { queue } = this.session.device;
    const staging = this.stagingChunk;
    for (let offsetPoints = 0; offsetPoints < pointCount; offsetPoints += chunkPoints) {
      const count = Math.min(chunkPoints, pointCount - offsetPoints);
      for (let i = 0; i < count; i += 1) {
        const src = (offsetPoints + i) * 3;
        const dst = i * 4;
        staging[dst] = positionsXyz[src];
        staging[dst + 1] = positionsXyz[src + 1];
        staging[dst + 2] = positionsXyz[src + 2];
        staging[dst + 3] = 1;
      }
      queue.writeBuffer(
        this.buffer,
        offsetPoints * SHARED_POINT_POSITION_BYTES_PER_POINT,
        staging.buffer,
        staging.byteOffset,
        count * SHARED_POINT_POSITION_BYTES_PER_POINT,
      );
    }

    this.pointCount = pointCount;
    this.sourceKind = options.sourceKind;
    this.sourceKey = options.sourceKey;
    this.sourceIdentity = options.sourceIdentity ?? options.sourceKey;
    this.sceneGeneration = options.sceneGeneration ?? this.sceneGeneration;
    this.pointVersion = options.pointVersion ?? this.generation + 1;
    this.activeNodeIds = options.activeNodeIds ? [...options.activeNodeIds] : [];
    this.pointIndexStride = Math.max(1, Math.floor(options.pointIndexStride ?? 1));
    this.generation += 1;
    this.uploadCount += 1;
    return this.getSnapshot();
  }

  uploadFromVec4(
    positionsVec4: Float32Array,
    options: SharedPointPositionUploadOptions,
  ): SharedPointPositionSnapshot | null {
    if (this.disposed || this.invalidated) return null;
    const pointCount = Math.max(
      0,
      Math.min(
        options.pointCount ?? Math.floor(positionsVec4.length / 4),
        Math.floor(positionsVec4.length / 4),
      ),
    );
    if (pointCount <= 0) {
      this.clear();
      return null;
    }
    if (!this.ensureCapacity(pointCount, options.minCapacityPoints) || !this.buffer) {
      return null;
    }

    this.session.device.queue.writeBuffer(
      this.buffer,
      0,
      positionsVec4.buffer,
      positionsVec4.byteOffset,
      pointCount * SHARED_POINT_POSITION_BYTES_PER_POINT,
    );

    this.pointCount = pointCount;
    this.sourceKind = options.sourceKind;
    this.sourceKey = options.sourceKey;
    this.sourceIdentity = options.sourceIdentity ?? options.sourceKey;
    this.sceneGeneration = options.sceneGeneration ?? this.sceneGeneration;
    this.pointVersion = options.pointVersion ?? this.generation + 1;
    this.activeNodeIds = options.activeNodeIds ? [...options.activeNodeIds] : [];
    this.pointIndexStride = Math.max(1, Math.floor(options.pointIndexStride ?? 1));
    this.generation += 1;
    this.uploadCount += 1;
    return this.getSnapshot();
  }

  clear(): void {
    if (this.disposed || this.invalidated) return;
    if (this.pointCount > 0) {
      this.pointCount = 0;
      this.generation += 1;
    }
    this.sourceKey = "";
    this.sourceIdentity = "";
    this.activeNodeIds = [];
    this.pointIndexStride = 1;
  }

  invalidate(): void {
    this.invalidated = true;
    this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const bufferToDestroy = this.buffer;
    this.buffer = null;
    this.stagingChunk = null;
    this.capacityPoints = 0;
    this.byteLength = 0;
    this.pointCount = 0;
    this.sourceKey = "";
    this.sourceIdentity = "";
    this.activeNodeIds = [];
    this.pointIndexStride = 1;
    this.budgetHandle.dispose();
    try {
      bufferToDestroy?.destroy();
    } catch {
      return;
    }
  }
}
