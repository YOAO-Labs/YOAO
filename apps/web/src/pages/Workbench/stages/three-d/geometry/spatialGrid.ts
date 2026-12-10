import * as THREE from "three";

const GRID_DIM = 64;

export interface SpatialRaycastHit {
  index: number;
  distanceSq: number;
}

export class SpatialPointGrid {
  readonly cols = GRID_DIM;
  readonly rows = GRID_DIM;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly cellW: number;
  readonly cellH: number;
  readonly invCellW: number;
  readonly invCellH: number;
  readonly cellOffsets: Uint32Array;
  readonly cellIndices: Uint32Array;
  readonly cellMinZ: Float32Array;
  readonly cellMaxZ: Float32Array;
  readonly pointCount: number;

  constructor(positions: Float32Array, pointCount = Math.floor(positions.length / 3)) {
    this.pointCount = pointCount;
    const totalCells = GRID_DIM * GRID_DIM;
    this.cellOffsets = new Uint32Array(totalCells + 1);
    this.cellIndices = new Uint32Array(pointCount);
    this.cellMinZ = new Float32Array(totalCells).fill(Infinity);
    this.cellMaxZ = new Float32Array(totalCells).fill(-Infinity);

    if (pointCount === 0) {
      this.minX = this.minY = this.minZ = 0;
      this.maxX = this.maxY = this.maxZ = 0;
      this.cellW = this.cellH = 1;
      this.invCellW = this.invCellH = 1;
      return;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      const x = positions[i3];
      const y = positions[i3 + 1];
      const z = positions[i3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minY = minY;
    this.maxY = maxY;
    this.minZ = minZ;
    this.maxZ = maxZ;

    const spanX = Math.max(maxX - minX, 1e-3);
    const spanY = Math.max(maxY - minY, 1e-3);
    this.cellW = spanX / GRID_DIM;
    this.cellH = spanY / GRID_DIM;
    this.invCellW = GRID_DIM / spanX;
    this.invCellH = GRID_DIM / spanY;

    const counts = new Uint32Array(totalCells);
    const maxIdx = GRID_DIM - 1;
    const invW = this.invCellW;
    const invH = this.invCellH;

    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      let cx = ((positions[i3] - minX) * invW) | 0;
      let cy = ((positions[i3 + 1] - minY) * invH) | 0;
      if (cx < 0) cx = 0;
      else if (cx > maxIdx) cx = maxIdx;
      if (cy < 0) cy = 0;
      else if (cy > maxIdx) cy = maxIdx;
      const cell = cy * GRID_DIM + cx;
      counts[cell] += 1;
      const z = positions[i3 + 2];
      if (z < this.cellMinZ[cell]) this.cellMinZ[cell] = z;
      if (z > this.cellMaxZ[cell]) this.cellMaxZ[cell] = z;
    }

    let offset = 0;
    for (let c = 0; c < totalCells; c += 1) {
      this.cellOffsets[c] = offset;
      offset += counts[c];
    }
    this.cellOffsets[totalCells] = offset;

    const writeCursor = new Uint32Array(this.cellOffsets.subarray(0, totalCells));
    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      let cx = ((positions[i3] - minX) * invW) | 0;
      let cy = ((positions[i3 + 1] - minY) * invH) | 0;
      if (cx < 0) cx = 0;
      else if (cx > maxIdx) cx = maxIdx;
      if (cy < 0) cy = 0;
      else if (cy > maxIdx) cy = maxIdx;
      const cell = cy * GRID_DIM + cx;
      this.cellIndices[writeCursor[cell]++] = i;
    }
  }

  raycast(ray: THREE.Ray, threshold: number, positions: Float32Array): SpatialRaycastHit | null {
    if (this.pointCount === 0) return null;
    const ox = ray.origin.x;
    const oy = ray.origin.y;
    const oz = ray.origin.z;
    const dx = ray.direction.x;
    const dy = ray.direction.y;
    const dz = ray.direction.z;
    const invDx = dx !== 0 ? 1 / dx : Infinity;
    const invDy = dy !== 0 ? 1 / dy : Infinity;
    const invDz = dz !== 0 ? 1 / dz : Infinity;
    const thresholdSq = threshold * threshold;

    const hitCells: number[] = [];
    const hitT: number[] = [];

    for (let cy = 0; cy < GRID_DIM; cy += 1) {
      const y0 = this.minY + cy * this.cellH - threshold;
      const y1 = y0 + this.cellH + 2 * threshold;
      let ty0 = (y0 - oy) * invDy;
      let ty1 = (y1 - oy) * invDy;
      if (ty0 > ty1) {
        const tmp = ty0;
        ty0 = ty1;
        ty1 = tmp;
      }
      if (ty1 < 0) continue;

      const rowBase = cy * GRID_DIM;
      for (let cx = 0; cx < GRID_DIM; cx += 1) {
        const cell = rowBase + cx;
        if (this.cellOffsets[cell] === this.cellOffsets[cell + 1]) continue;

        const x0 = this.minX + cx * this.cellW - threshold;
        const x1 = x0 + this.cellW + 2 * threshold;
        let tx0 = (x0 - ox) * invDx;
        let tx1 = (x1 - ox) * invDx;
        if (tx0 > tx1) {
          const tmp = tx0;
          tx0 = tx1;
          tx1 = tmp;
        }
        const tEnterXY = tx0 > ty0 ? tx0 : ty0;
        const tExitXY = tx1 < ty1 ? tx1 : ty1;
        if (tExitXY < 0 || tEnterXY > tExitXY) continue;

        const z0 = this.cellMinZ[cell] - threshold;
        const z1 = this.cellMaxZ[cell] + threshold;
        let tz0 = (z0 - oz) * invDz;
        let tz1 = (z1 - oz) * invDz;
        if (tz0 > tz1) {
          const tmp = tz0;
          tz0 = tz1;
          tz1 = tmp;
        }
        const tEnter = tEnterXY > tz0 ? tEnterXY : tz0;
        const tExit = tExitXY < tz1 ? tExitXY : tz1;
        if (tExit < 0 || tEnter > tExit) continue;

        hitCells.push(cell);
        hitT.push(tEnter > 0 ? tEnter : 0);
      }
    }

    if (hitCells.length === 0) return null;

    const order = Array.from({ length: hitCells.length }, (_, i) => i);
    order.sort((a, b) => hitT[a] - hitT[b]);

    let bestIndex = -1;
    let bestRayDist = Infinity;
    let bestPerpSq = Infinity;

    for (let k = 0; k < order.length; k += 1) {
      const idx = order[k];
      if (hitT[idx] > bestRayDist + threshold) break;
      const cell = hitCells[idx];
      const start = this.cellOffsets[cell];
      const end = this.cellOffsets[cell + 1];
      for (let p = start; p < end; p += 1) {
        const pi = this.cellIndices[p];
        const i3 = pi * 3;
        const vx = positions[i3] - ox;
        const vy = positions[i3 + 1] - oy;
        const vz = positions[i3 + 2] - oz;
        const t = vx * dx + vy * dy + vz * dz;
        if (t < 0 || t > bestRayDist) continue;
        const rx = vx - t * dx;
        const ry = vy - t * dy;
        const rz = vz - t * dz;
        const perpSq = rx * rx + ry * ry + rz * rz;
        if (
          perpSq <= thresholdSq &&
          (t < bestRayDist || (t === bestRayDist && perpSq < bestPerpSq))
        ) {
          bestRayDist = t;
          bestPerpSq = perpSq;
          bestIndex = pi;
        }
      }
    }

    return bestIndex >= 0 ? { index: bestIndex, distanceSq: bestPerpSq } : null;
  }

  extractAabbPoints(
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    minZ: number,
    maxZ: number,
    positions: Float32Array,
    colors: Float32Array,
    maxOutputPoints: number,
  ): { positions: Float32Array; colors: Float32Array; count: number } | null {
    if (this.pointCount === 0)
      return { positions: new Float32Array(0), colors: new Float32Array(0), count: 0 };
    const maxIdx = GRID_DIM - 1;
    const cx0 = Math.max(0, Math.min(maxIdx, Math.floor((minX - this.minX) * this.invCellW)));
    const cx1 = Math.max(0, Math.min(maxIdx, Math.floor((maxX - this.minX) * this.invCellW)));
    const cy0 = Math.max(0, Math.min(maxIdx, Math.floor((minY - this.minY) * this.invCellH)));
    const cy1 = Math.max(0, Math.min(maxIdx, Math.floor((maxY - this.minY) * this.invCellH)));

    let candidateTotal = 0;
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const rowBase = cy * GRID_DIM;
      for (let cx = cx0; cx <= cx1; cx += 1) {
        const cell = rowBase + cx;
        if (this.cellMaxZ[cell] < minZ || this.cellMinZ[cell] > maxZ) continue;
        candidateTotal += this.cellOffsets[cell + 1] - this.cellOffsets[cell];
      }
    }
    if (candidateTotal === 0) {
      return { positions: new Float32Array(0), colors: new Float32Array(0), count: 0 };
    }
    if (candidateTotal > maxOutputPoints) return null;

    const outPos = new Float32Array(candidateTotal * 3);
    const outCol = new Float32Array(candidateTotal * 3);
    let count = 0;
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const rowBase = cy * GRID_DIM;
      for (let cx = cx0; cx <= cx1; cx += 1) {
        const cell = rowBase + cx;
        if (this.cellMaxZ[cell] < minZ || this.cellMinZ[cell] > maxZ) continue;
        const start = this.cellOffsets[cell];
        const end = this.cellOffsets[cell + 1];
        for (let p = start; p < end; p += 1) {
          const pi = this.cellIndices[p];
          const i3 = pi * 3;
          const x = positions[i3];
          const y = positions[i3 + 1];
          const z = positions[i3 + 2];
          if (x < minX || x > maxX || y < minY || y > maxY || z < minZ || z > maxZ) continue;
          const d3 = count * 3;
          outPos[d3] = x;
          outPos[d3 + 1] = y;
          outPos[d3 + 2] = z;
          outCol[d3] = colors[i3];
          outCol[d3 + 1] = colors[i3 + 1];
          outCol[d3 + 2] = colors[i3 + 2];
          count += 1;
        }
      }
    }
    return {
      positions: outPos.subarray(0, count * 3),
      colors: outCol.subarray(0, count * 3),
      count,
    };
  }

  forEachPointInSphere(
    centerX: number,
    centerY: number,
    centerZ: number,
    radius: number,
    positions: Float32Array,
    visit: (index: number) => boolean | void,
  ): void {
    if (this.pointCount === 0 || radius <= 0) return;
    const maxIdx = GRID_DIM - 1;
    const cx0 = Math.max(
      0,
      Math.min(maxIdx, Math.floor((centerX - radius - this.minX) * this.invCellW)),
    );
    const cx1 = Math.max(
      0,
      Math.min(maxIdx, Math.floor((centerX + radius - this.minX) * this.invCellW)),
    );
    const cy0 = Math.max(
      0,
      Math.min(maxIdx, Math.floor((centerY - radius - this.minY) * this.invCellH)),
    );
    const cy1 = Math.max(
      0,
      Math.min(maxIdx, Math.floor((centerY + radius - this.minY) * this.invCellH)),
    );
    const minZ = centerZ - radius;
    const maxZ = centerZ + radius;
    const radiusSq = radius * radius;
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const rowBase = cy * GRID_DIM;
      for (let cx = cx0; cx <= cx1; cx += 1) {
        const cell = rowBase + cx;
        if (this.cellMaxZ[cell] < minZ || this.cellMinZ[cell] > maxZ) continue;
        const start = this.cellOffsets[cell];
        const end = this.cellOffsets[cell + 1];
        for (let p = start; p < end; p += 1) {
          const pi = this.cellIndices[p];
          const i3 = pi * 3;
          const dx = positions[i3] - centerX;
          const dy = positions[i3 + 1] - centerY;
          const dz = positions[i3 + 2] - centerZ;
          if (dx * dx + dy * dy + dz * dz <= radiusSq) {
            if (visit(pi) === false) return;
          }
        }
      }
    }
  }
}
