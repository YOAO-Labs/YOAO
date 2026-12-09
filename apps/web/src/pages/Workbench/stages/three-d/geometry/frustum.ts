import * as THREE from "three";

import type { SensorCalibration } from "@/types";

import { fitBottom, fitYaw, psrFromPoints } from "./autofit";
import type { Psr } from "./triview";

type Vec3 = [number, number, number];

const MIN_CLUSTER_POINTS = 3;

export interface SeedRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RectSelection {
  indices: number[];
  depths: number[];
}

export function normalizeRect(ax: number, ay: number, bx: number, by: number): SeedRect {
  return {
    x0: Math.min(ax, bx),
    y0: Math.min(ay, by),
    x1: Math.max(ax, bx),
    y1: Math.max(ay, by),
  };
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

export function selectPointsInRect(
  positions: Float32Array,
  rect: SeedRect,
  calib: SensorCalibration,
): RectSelection {
  const n = Math.floor(positions.length / 3);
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
  const { x0, y0, x1, y1 } = rect;
  const indices: number[] = [];
  const outDepths: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const x = positions[i3];
    const y = positions[i3 + 1];
    const z = positions[i3 + 2];
    const w = p20 * x + p21 * y + p22 * z + p23;
    if (w <= 0) continue;
    const invW = 1 / w;
    const u = (p00 * x + p01 * y + p02 * z + p03) * invW;
    if (u < x0 || u > x1) continue;
    const v = (p10 * x + p11 * y + p12 * z + p13) * invW;
    if (v < y0 || v > y1) continue;
    indices.push(i);
    outDepths.push(w);
  }
  return { indices, depths: outDepths };
}

function selectForegroundCluster({ indices, depths }: RectSelection): number[] {
  if (indices.length < MIN_CLUSTER_POINTS) return [];
  const byDepth = indices.map((_, index) => index).sort((a, b) => depths[a] - depths[b]);
  let start = 0;
  for (let end = 1; end <= byDepth.length; end++) {
    const near = depths[byDepth[end - 1]];
    const maxGap = Math.min(1.5, Math.max(0.75, near * 0.03));
    if (end < byDepth.length && depths[byDepth[end]] - near <= maxGap) continue;
    if (end - start >= MIN_CLUSTER_POINTS) {
      const cluster = new Array<number>(end - start);
      for (let i = start; i < end; i++) cluster[i - start] = indices[byDepth[i]];
      return cluster;
    }
    start = end;
  }
  return [];
}

export function fitCameraSeedBox(
  positions: Float32Array,
  rect: SeedRect,
  calibration: SensorCalibration,
): Psr | null {
  const indices = selectForegroundCluster(selectPointsInRect(positions, rect, calibration));
  if (indices.length === 0) return null;
  const points = gatherPoints(positions, indices);
  return fitBottom(points, fitYaw(points, psrFromPoints(points)));
}

export function gatherPoints(positions: Float32Array, indices: number[]): Float32Array {
  const out = new Float32Array(indices.length * 3);
  for (let i = 0; i < indices.length; i++) {
    const p = indices[i] * 3;
    out[i * 3] = positions[p];
    out[i * 3 + 1] = positions[p + 1];
    out[i * 3 + 2] = positions[p + 2];
  }
  return out;
}

export function centralRay(
  rect: SeedRect,
  calib: SensorCalibration,
): { origin: Vec3; direction: Vec3 } {
  const cx = (rect.x0 + rect.x1) / 2;
  const cy = (rect.y0 + rect.y1) / 2;
  const K = calib.intrinsic;
  const invK = new THREE.Matrix3()
    .set(K[0], K[1], K[2], K[3], K[4], K[5], K[6], K[7], K[8])
    .invert();
  const dCam = new THREE.Vector3(cx, cy, 1).applyMatrix3(invK);
  const e = calib.extrinsic;
  const M = new THREE.Matrix4().set(
    e[0],
    e[1],
    e[2],
    e[3],
    e[4],
    e[5],
    e[6],
    e[7],
    e[8],
    e[9],
    e[10],
    e[11],
    e[12],
    e[13],
    e[14],
    e[15],
  );
  if (calib.rect) {
    const r = calib.rect;
    M.premultiply(
      new THREE.Matrix4().set(
        r[0],
        r[1],
        r[2],
        r[3],
        r[4],
        r[5],
        r[6],
        r[7],
        r[8],
        r[9],
        r[10],
        r[11],
        r[12],
        r[13],
        r[14],
        r[15],
      ),
    );
  }
  const invM = M.clone().invert();
  const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(invM);
  const direction = dCam.clone().transformDirection(invM);
  return {
    origin: [origin.x, origin.y, origin.z],
    direction: [direction.x, direction.y, direction.z],
  };
}
