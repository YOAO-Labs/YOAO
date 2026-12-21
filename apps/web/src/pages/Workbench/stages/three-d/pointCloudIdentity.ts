import type {
  AapPointCloudLodManifestV1,
  AapPointCloudLodNodeV1,
} from "../../engine-gpu/octreeCullCompute";
import type { LidarAxisConvention } from "./geometry/axisConvention";
import type { DecodedPointCloudFrame } from "./geometry/pointcloudFrame";
import type { OctreeLodFetch } from "./pointCloudAssetCache";

export type PointCloudSourceKind = "pcd" | "octree";

export interface PointDrawSlotMapping {
  readonly pointCount: number;
  readonly interleaved: boolean;
  readonly logicalToDrawSlot: Uint32Array | null;
  readonly drawSlotToLogical: Uint32Array | null;
  toDrawSlot(logicalIndex: number): number;
  toLogicalIndex(drawSlot: number): number;
}

export interface PointCloudPointIdentity {
  readonly sourceKind: PointCloudSourceKind;
  readonly sourceIdentity: string;
  readonly sceneGeneration: number;
  readonly activeNodeIds: readonly string[];
  readonly pointVersion: number;
  readonly pointIndexStride: number;
  readonly sourcePointCount: number;
  readonly renderedPointCount: number;
  readonly drawSlotMapping: PointDrawSlotMapping;
}

export type PointCloudPointVersion = PointCloudPointIdentity;

export interface PointCloudVersionToken {
  readonly sceneGeneration: number;
  readonly pointVersion: number;
  readonly sourceKind: PointCloudSourceKind;
  readonly sourceIdentity: string;
}

export interface PointCloudRecoveryViewSnapshot {
  readonly position: [number, number, number];
  readonly target: [number, number, number];
  readonly up: [number, number, number];
  readonly mode: "orbit" | "bev";
  readonly orthoHalfHeight?: number;
  readonly orthoZoom?: number;
}

export type PointCloudRecoveryState =
  | { readonly kind: "ready"; readonly version: PointCloudPointVersion }
  | {
      readonly kind: "recovering";
      readonly reason: string;
      readonly previousView: PointCloudRecoveryViewSnapshot | null;
    }
  | { readonly kind: "source-unavailable"; readonly reason: string };

export interface PcdRecoveryDescriptor {
  readonly kind: "pcd";
  readonly sourceIdentity: string;
  readonly url: string | null;
  readonly axisConvention: LidarAxisConvention;
  readonly decimateThreshold: number;
  readonly ownerKey: string;
  readonly decodedFrame: DecodedPointCloudFrame | null;
}

export interface OctreeRecoveryDescriptor {
  readonly kind: "octree";
  readonly sourceIdentity: string;
  readonly sourceUrl: string | null;
  readonly manifestUrl: string | null;
  readonly axisConvention: LidarAxisConvention;
  readonly manifest: AapPointCloudLodManifestV1;
  readonly activeNodes: readonly AapPointCloudLodNodeV1[];
  readonly packedNodes: ReadonlyMap<string, Uint8Array>;
  readonly chunkUrl?: string;
  readonly fetchImpl?: OctreeLodFetch;
  readonly frustumCullPoints: boolean;
  readonly preferNativeRgb: boolean;
  readonly pointBudget: number;
  readonly ownerKey: string;
}

export type PointCloudRecoveryDescriptor = PcdRecoveryDescriptor | OctreeRecoveryDescriptor;

export function fillInterleavedDrawSlotMapping(
  pointCount: number,
  logicalToDrawSlot: Uint32Array,
  drawSlotToLogical: Uint32Array,
): void {
  if (pointCount <= 0) return;
  let slot = 0;
  for (let stride = 2 ** Math.floor(Math.log2(pointCount)); stride >= 1; stride /= 2) {
    for (let index = stride - 1; index < pointCount; index += stride * 2) {
      logicalToDrawSlot[index] = slot;
      drawSlotToLogical[slot] = index;
      slot += 1;
    }
  }
}

export function createIdentityDrawSlotMapping(pointCount: number): PointDrawSlotMapping {
  const safeCount = Math.max(0, Math.floor(pointCount));
  return {
    pointCount: safeCount,
    interleaved: false,
    logicalToDrawSlot: null,
    drawSlotToLogical: null,
    toDrawSlot(logicalIndex: number): number {
      if (!Number.isInteger(logicalIndex) || logicalIndex < 0 || logicalIndex >= safeCount) {
        return -1;
      }
      return logicalIndex;
    },
    toLogicalIndex(drawSlot: number): number {
      if (!Number.isInteger(drawSlot) || drawSlot < 0 || drawSlot >= safeCount) {
        return -1;
      }
      return drawSlot;
    },
  };
}

export function createInterleavedDrawSlotMapping(
  pointCount: number,
  logicalToDrawSlot?: Uint32Array,
  drawSlotToLogical?: Uint32Array,
): PointDrawSlotMapping {
  const safeCount = Math.max(0, Math.floor(pointCount));
  if (safeCount === 0) return createIdentityDrawSlotMapping(0);
  const toSlot =
    logicalToDrawSlot && logicalToDrawSlot.length >= safeCount
      ? logicalToDrawSlot.subarray(0, safeCount)
      : new Uint32Array(safeCount);
  const toLogical =
    drawSlotToLogical && drawSlotToLogical.length >= safeCount
      ? drawSlotToLogical.subarray(0, safeCount)
      : new Uint32Array(safeCount);
  if (!logicalToDrawSlot || !drawSlotToLogical) {
    fillInterleavedDrawSlotMapping(safeCount, toSlot, toLogical);
  }
  return {
    pointCount: safeCount,
    interleaved: true,
    logicalToDrawSlot: toSlot,
    drawSlotToLogical: toLogical,
    toDrawSlot(logicalIndex: number): number {
      if (!Number.isInteger(logicalIndex) || logicalIndex < 0 || logicalIndex >= safeCount) {
        return -1;
      }
      return toSlot[logicalIndex];
    },
    toLogicalIndex(drawSlot: number): number {
      if (!Number.isInteger(drawSlot) || drawSlot < 0 || drawSlot >= safeCount) {
        return -1;
      }
      return toLogical[drawSlot];
    },
  };
}

export function toPointCloudVersionToken(version: PointCloudPointVersion): PointCloudVersionToken {
  return {
    sceneGeneration: version.sceneGeneration,
    pointVersion: version.pointVersion,
    sourceKind: version.sourceKind,
    sourceIdentity: version.sourceIdentity,
  };
}

export function isPointCloudVersionCurrent(
  current: PointCloudPointVersion | null,
  expected: PointCloudVersionToken | null,
): boolean {
  if (!current || !expected) return false;
  return (
    current.sceneGeneration === expected.sceneGeneration &&
    current.pointVersion === expected.pointVersion &&
    current.sourceKind === expected.sourceKind &&
    current.sourceIdentity === expected.sourceIdentity
  );
}

export function resolvePcdFilePointIndex(
  version: PointCloudPointVersion | null,
  logicalIndex: number,
): number | null {
  if (
    !version ||
    version.sourceKind !== "pcd" ||
    version.pointIndexStride <= 0 ||
    !Number.isInteger(logicalIndex) ||
    logicalIndex < 0 ||
    logicalIndex >= version.renderedPointCount
  ) {
    return null;
  }
  return logicalIndex * version.pointIndexStride;
}

export function resolveLogicalIndexFromPcdFileIndex(
  version: PointCloudPointVersion | null,
  filePointIndex: number,
): number | null {
  if (
    !version ||
    version.sourceKind !== "pcd" ||
    version.pointIndexStride <= 0 ||
    !Number.isInteger(filePointIndex) ||
    filePointIndex < 0 ||
    filePointIndex % version.pointIndexStride !== 0
  ) {
    return null;
  }
  const logicalIndex = filePointIndex / version.pointIndexStride;
  if (logicalIndex < 0 || logicalIndex >= version.renderedPointCount) return null;
  return logicalIndex;
}

export function resolveDrawSlotFromPcdFileIndex(
  version: PointCloudPointVersion | null,
  filePointIndex: number,
): number | null {
  const logicalIndex = resolveLogicalIndexFromPcdFileIndex(version, filePointIndex);
  if (logicalIndex === null || !version) return null;
  const slot = version.drawSlotMapping.toDrawSlot(logicalIndex);
  return slot >= 0 ? slot : null;
}

export function resolvePcdFileIndexFromDrawSlot(
  version: PointCloudPointVersion | null,
  drawSlot: number,
): number | null {
  if (!version || version.sourceKind !== "pcd") return null;
  const logicalIndex = version.drawSlotMapping.toLogicalIndex(drawSlot);
  if (logicalIndex < 0) return null;
  return resolvePcdFilePointIndex(version, logicalIndex);
}
