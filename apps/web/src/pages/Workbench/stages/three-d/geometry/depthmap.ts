import type { SensorCalibration } from "@/types";

export interface DepthRaster {
  cols: number;
  rows: number;
  cell: number;
  width: number;
  height: number;
  depth: Float32Array;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  u: Float32Array;
  v: Float32Array;
  minDepth: number;
  maxDepth: number;
}

export interface GpuDepthRaster {
  cols: number;
  rows: number;
  depth: Float32Array;
}

function composeProjectionMatrix(calib: SensorCalibration): Float64Array {
  const { extrinsic: e, intrinsic: k, rect } = calib;
  let m00 = e[0],
    m01 = e[1],
    m02 = e[2],
    m03 = e[3];
  let m10 = e[4],
    m11 = e[5],
    m12 = e[6],
    m13 = e[7];
  let m20 = e[8],
    m21 = e[9],
    m22 = e[10],
    m23 = e[11];
  if (rect) {
    const r00 = rect[0] * m00 + rect[1] * m10 + rect[2] * m20;
    const r01 = rect[0] * m01 + rect[1] * m11 + rect[2] * m21;
    const r02 = rect[0] * m02 + rect[1] * m12 + rect[2] * m22;
    const r03 = rect[0] * m03 + rect[1] * m13 + rect[2] * m23 + rect[3];
    const r10 = rect[4] * m00 + rect[5] * m10 + rect[6] * m20;
    const r11 = rect[4] * m01 + rect[5] * m11 + rect[6] * m21;
    const r12 = rect[4] * m02 + rect[5] * m12 + rect[6] * m22;
    const r13 = rect[4] * m03 + rect[5] * m13 + rect[6] * m23 + rect[7];
    const r20 = rect[8] * m00 + rect[9] * m10 + rect[10] * m20;
    const r21 = rect[8] * m01 + rect[9] * m11 + rect[10] * m21;
    const r22 = rect[8] * m02 + rect[9] * m12 + rect[10] * m22;
    const r23 = rect[8] * m03 + rect[9] * m13 + rect[10] * m23 + rect[11];
    m00 = r00;
    m01 = r01;
    m02 = r02;
    m03 = r03;
    m10 = r10;
    m11 = r11;
    m12 = r12;
    m13 = r13;
    m20 = r20;
    m21 = r21;
    m22 = r22;
    m23 = r23;
  }
  const out = new Float64Array(12);
  out[0] = k[0] * m00 + k[1] * m10 + k[2] * m20;
  out[1] = k[0] * m01 + k[1] * m11 + k[2] * m21;
  out[2] = k[0] * m02 + k[1] * m12 + k[2] * m22;
  out[3] = k[0] * m03 + k[1] * m13 + k[2] * m23;
  out[4] = k[3] * m00 + k[4] * m10 + k[5] * m20;
  out[5] = k[3] * m01 + k[4] * m11 + k[5] * m21;
  out[6] = k[3] * m02 + k[4] * m12 + k[5] * m22;
  out[7] = k[3] * m03 + k[4] * m13 + k[5] * m23;
  out[8] = k[6] * m00 + k[7] * m10 + k[8] * m20;
  out[9] = k[6] * m01 + k[7] * m11 + k[8] * m21;
  out[10] = k[6] * m02 + k[7] * m12 + k[8] * m22;
  out[11] = k[6] * m03 + k[7] * m13 + k[8] * m23;
  return out;
}

export function buildDepthRaster(
  positions: Float32Array,
  calib: SensorCalibration,
  width: number,
  height: number,
  cell = 8,
): DepthRaster {
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const depth = new Float32Array(cols * rows).fill(Infinity);
  const x = new Float32Array(cols * rows);
  const y = new Float32Array(cols * rows);
  const z = new Float32Array(cols * rows);
  const u = new Float32Array(cols * rows);
  const v = new Float32Array(cols * rows);
  let minDepth = Infinity;
  let maxDepth = -Infinity;

  const p = composeProjectionMatrix(calib);
  const p00 = p[0],
    p01 = p[1],
    p02 = p[2],
    p03 = p[3];
  const p10 = p[4],
    p11 = p[5],
    p12 = p[6],
    p13 = p[7];
  const p20 = p[8],
    p21 = p[9],
    p22 = p[10],
    p23 = p[11];
  const invCell = 1 / cell;
  const maxCol = cols - 1;
  const maxRow = rows - 1;

  const n = (positions.length / 3) | 0;
  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    const py = positions[i3 + 1];
    const pz = positions[i3 + 2];
    const w = p20 * px + p21 * py + p22 * pz + p23;
    if (w <= 0) continue;
    const invW = 1 / w;
    const pu = (p00 * px + p01 * py + p02 * pz + p03) * invW;
    if (pu < 0 || pu >= width) continue;
    const pv = (p10 * px + p11 * py + p12 * pz + p13) * invW;
    if (pv < 0 || pv >= height) continue;
    let col = (pu * invCell) | 0;
    let row = (pv * invCell) | 0;
    if (col > maxCol) col = maxCol;
    if (row > maxRow) row = maxRow;
    const c = row * cols + col;
    if (w < depth[c]) {
      depth[c] = w;
      x[c] = px;
      y[c] = py;
      z[c] = pz;
      u[c] = pu;
      v[c] = pv;
    }
    if (w < minDepth) minDepth = w;
    if (w > maxDepth) maxDepth = w;
  }

  return { cols, rows, cell, width, height, depth, x, y, z, u, v, minDepth, maxDepth };
}

export function buildGpuDepthRaster(
  positions: Float32Array,
  calib: SensorCalibration,
  width: number,
  height: number,
  cell = 8,
): GpuDepthRaster {
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const depth = new Float32Array(cols * rows).fill(1e20);

  const p = composeProjectionMatrix(calib);
  const p00 = p[0],
    p01 = p[1],
    p02 = p[2],
    p03 = p[3];
  const p10 = p[4],
    p11 = p[5],
    p12 = p[6],
    p13 = p[7];
  const p20 = p[8],
    p21 = p[9],
    p22 = p[10],
    p23 = p[11];
  const invCell = 1 / cell;
  const maxCol = cols - 1;
  const maxRow = rows - 1;

  const n = (positions.length / 3) | 0;
  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    const py = positions[i3 + 1];
    const pz = positions[i3 + 2];
    const w = p20 * px + p21 * py + p22 * pz + p23;
    if (w <= 0) continue;
    const invW = 1 / w;
    const pu = (p00 * px + p01 * py + p02 * pz + p03) * invW;
    if (pu < 0 || pu >= width) continue;
    const pv = (p10 * px + p11 * py + p12 * pz + p13) * invW;
    if (pv < 0 || pv >= height) continue;
    let col = (pu * invCell) | 0;
    let row = (pv * invCell) | 0;
    if (col > maxCol) col = maxCol;
    if (row > maxRow) row = maxRow;
    const index = row * cols + col;
    if (w < depth[index]) depth[index] = w;
  }

  return { cols, rows, depth };
}

export function sampleDepth(
  raster: DepthRaster,
  u: number,
  v: number,
): { depth: number; point: [number, number, number] } | null {
  const { cols, rows, cell, depth, x, y, z } = raster;
  const col = Math.floor(u / cell);
  const row = Math.floor(v / cell);
  let best = -1;
  let bestDepth = Infinity;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const r = row + dr;
      const cc = col + dc;
      if (r < 0 || r >= rows || cc < 0 || cc >= cols) continue;
      const idx = r * cols + cc;
      if (depth[idx] < bestDepth) {
        bestDepth = depth[idx];
        best = idx;
      }
    }
  }
  if (best < 0 || !isFinite(bestDepth)) return null;
  return { depth: bestDepth, point: [x[best], y[best], z[best]] };
}
