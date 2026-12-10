import { SpatialPointGrid } from "./spatialGrid";

export type PointMaskDrawConflictMode = "unlabeled_only" | "overwrite" | "overlay";

export interface PointMaskDepthGate {
  enabled: boolean;
  minDepthM: number;
  maxDepthM: number;
}

export interface ExistingPointMask {
  id: string;
  indices: readonly number[];
  editable: boolean;
}

export interface PointMaskConflictResult {
  nextTargetIndices: number[];
  updatedOtherMasks: Array<{ id: string; nextIndices: number[] }>;
}

export function resolvePointMaskDrawConflict(options: {
  pickedIndices: readonly number[];
  targetMaskId: string | null;
  targetIndices: readonly number[];
  otherMasks: readonly ExistingPointMask[];
  mode: PointMaskDrawConflictMode;
  subtract: boolean;
}): PointMaskConflictResult {
  const { pickedIndices, targetMaskId, targetIndices, otherMasks, mode, subtract } = options;
  const targetSet = new Set(targetIndices);
  const updatedOtherMasks: Array<{ id: string; nextIndices: number[] }> = [];

  if (subtract) {
    for (const idx of pickedIndices) targetSet.delete(idx);
    return {
      nextTargetIndices: [...targetSet].sort((a, b) => a - b),
      updatedOtherMasks,
    };
  }

  if (mode === "unlabeled_only") {
    const occupied = new Set<number>();
    for (const mask of otherMasks) {
      if (mask.id === targetMaskId) continue;
      for (const idx of mask.indices) occupied.add(idx);
    }
    for (const idx of pickedIndices) {
      if (!occupied.has(idx)) targetSet.add(idx);
    }
    return {
      nextTargetIndices: [...targetSet].sort((a, b) => a - b),
      updatedOtherMasks,
    };
  }

  if (mode === "overwrite") {
    const pickedSet = new Set(pickedIndices);
    const lockedOccupied = new Set<number>();
    for (const mask of otherMasks) {
      if (mask.id === targetMaskId) continue;
      if (!mask.editable) {
        for (const idx of mask.indices) lockedOccupied.add(idx);
        continue;
      }
      let changed = false;
      const kept: number[] = [];
      for (const idx of mask.indices) {
        if (pickedSet.has(idx)) {
          changed = true;
        } else {
          kept.push(idx);
        }
      }
      if (changed) {
        updatedOtherMasks.push({ id: mask.id, nextIndices: kept });
      }
    }
    for (const idx of pickedIndices) {
      if (!lockedOccupied.has(idx)) targetSet.add(idx);
    }
    return {
      nextTargetIndices: [...targetSet].sort((a, b) => a - b),
      updatedOtherMasks,
    };
  }

  for (const idx of pickedIndices) targetSet.add(idx);
  return {
    nextTargetIndices: [...targetSet].sort((a, b) => a - b),
    updatedOtherMasks,
  };
}

export interface RegionGrowOptions {
  radiusM?: number;
  maxPoints?: number;
  minZ?: number | null;
  maxZ?: number | null;
  pointIndexStride?: number;
  isPointAllowed?: (x: number, y: number, z: number) => boolean;
}

export function euclideanRegionGrow(
  positions: Float32Array,
  seedRenderedIndex: number,
  grid?: SpatialPointGrid | null,
  options: RegionGrowOptions = {},
): number[] {
  const count = Math.floor(positions.length / 3);
  if (count === 0 || seedRenderedIndex < 0 || seedRenderedIndex >= count) return [];
  const radiusM = Math.max(0.05, options.radiusM ?? 0.45);
  const maxPoints = Math.max(1, options.maxPoints ?? 12_000);
  const minZ = options.minZ ?? null;
  const maxZ = options.maxZ ?? null;
  const stride = Math.max(1, options.pointIndexStride ?? 1);
  const isAllowed = options.isPointAllowed;

  const seed3 = seedRenderedIndex * 3;
  const sx = positions[seed3];
  const sy = positions[seed3 + 1];
  const sz = positions[seed3 + 2];
  if (minZ !== null && sz < minZ) return [];
  if (maxZ !== null && sz > maxZ) return [];
  if (isAllowed && !isAllowed(sx, sy, sz)) return [];

  const spatial = grid ?? new SpatialPointGrid(positions, count);
  const visited = new Uint8Array(count);
  const queue = new Int32Array(Math.min(count, maxPoints));
  let head = 0;
  let tail = 0;
  visited[seedRenderedIndex] = 1;
  queue[tail++] = seedRenderedIndex;

  while (head < tail && tail < maxPoints) {
    const current = queue[head++];
    const c3 = current * 3;
    const cx = positions[c3];
    const cy = positions[c3 + 1];
    const cz = positions[c3 + 2];
    spatial.forEachPointInSphere(cx, cy, cz, radiusM, positions, (neighbor) => {
      if (visited[neighbor]) return;
      const n3 = neighbor * 3;
      const nx = positions[n3];
      const ny = positions[n3 + 1];
      const nz = positions[n3 + 2];
      if (minZ !== null && nz < minZ) return;
      if (maxZ !== null && nz > maxZ) return;
      if (isAllowed && !isAllowed(nx, ny, nz)) return;
      visited[neighbor] = 1;
      queue[tail++] = neighbor;
      if (tail >= maxPoints) return false;
      return;
    });
  }

  const out: number[] = new Array(tail);
  for (let i = 0; i < tail; i += 1) {
    out[i] = queue[i] * stride;
  }
  out.sort((a, b) => a - b);
  return out;
}
