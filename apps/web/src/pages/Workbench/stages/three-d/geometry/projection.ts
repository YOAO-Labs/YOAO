import type { Geometry, SensorCalibration } from "@/types";
import * as THREE from "three";
import { psrToCorners } from "./box3d";

export interface ProjectionResult {
  pixels: [number, number][];
  visible: boolean[];
  depths: number[];
}

export const BOX_EDGES: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [4, 5],
  [5, 6],
  [6, 7],
  [7, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

function matVec(m: ArrayLike<number>, v: ArrayLike<number>, n: number): number[] {
  const out = new Array<number>(n);
  for (let r = 0; r < n; r++) {
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += m[r * n + i] * v[i];
    }
    out[r] = acc;
  }
  return out;
}

const INVERSE_EPSILON = 1e-12;

function invertRowMajor3(values: ArrayLike<number>): THREE.Matrix3 | null {
  if (values.length !== 9 || Array.from(values).some((value) => !Number.isFinite(value))) {
    return null;
  }
  const matrix = new THREE.Matrix3().set(
    values[0],
    values[1],
    values[2],
    values[3],
    values[4],
    values[5],
    values[6],
    values[7],
    values[8],
  );
  const determinant = matrix.determinant();
  return Number.isFinite(determinant) && Math.abs(determinant) > INVERSE_EPSILON
    ? matrix.invert()
    : null;
}

function invertRowMajor4(values: ArrayLike<number>): THREE.Matrix4 | null {
  if (values.length !== 16 || Array.from(values).some((value) => !Number.isFinite(value))) {
    return null;
  }
  const matrix = new THREE.Matrix4().set(
    values[0],
    values[1],
    values[2],
    values[3],
    values[4],
    values[5],
    values[6],
    values[7],
    values[8],
    values[9],
    values[10],
    values[11],
    values[12],
    values[13],
    values[14],
    values[15],
  );
  const determinant = matrix.determinant();
  return Number.isFinite(determinant) && Math.abs(determinant) > INVERSE_EPSILON
    ? matrix.invert()
    : null;
}

export function projectPoints(
  points: ReadonlyArray<THREE.Vector3 | readonly [number, number, number]>,
  calib: SensorCalibration,
): ProjectionResult {
  const { extrinsic, intrinsic, rect } = calib;
  const pixels: [number, number][] = [];
  const visible: boolean[] = [];
  const depths: number[] = [];

  for (const p of points) {
    const x = p instanceof THREE.Vector3 ? p.x : p[0];
    const y = p instanceof THREE.Vector3 ? p.y : p[1];
    const z = p instanceof THREE.Vector3 ? p.z : p[2];

    let cam = matVec(extrinsic, [x, y, z, 1], 4);

    if (rect) {
      cam = matVec(rect, cam, 4);
    }

    const xyz = [cam[0], cam[1], cam[2]];

    const uvw = matVec(intrinsic, xyz, 3);
    const w = uvw[2];

    if (w === 0) {
      pixels.push([NaN, NaN]);
    } else {
      pixels.push([uvw[0] / w, uvw[1] / w]);
    }

    visible.push(w > 0);
    depths.push(w);
  }

  return { pixels, visible, depths };
}

export function unprojectPixelAtDepth(
  pixel: readonly [number, number],
  depth: number,
  calibration: SensorCalibration,
): [number, number, number] | null {
  const [u, v] = pixel;
  if (!Number.isFinite(u) || !Number.isFinite(v) || !Number.isFinite(depth) || depth <= 0) {
    return null;
  }

  const inverseIntrinsic = invertRowMajor3(calibration.intrinsic);
  const inverseExtrinsic = invertRowMajor4(calibration.extrinsic);
  if (!inverseIntrinsic || !inverseExtrinsic) return null;

  const camera = new THREE.Vector3(u * depth, v * depth, depth).applyMatrix3(inverseIntrinsic);
  if (![camera.x, camera.y, camera.z].every(Number.isFinite)) return null;

  const point = new THREE.Vector4(camera.x, camera.y, camera.z, 1);
  if (calibration.rect) {
    const inverseRect = invertRowMajor4(calibration.rect);
    if (!inverseRect) return null;
    point.applyMatrix4(inverseRect);
  }
  point.applyMatrix4(inverseExtrinsic);

  if (![point.x, point.y, point.z, point.w].every(Number.isFinite)) return null;
  if (Math.abs(point.w) <= INVERSE_EPSILON) return null;
  return [point.x / point.w, point.y / point.w, point.z / point.w];
}

export interface WorldCameraPose {
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
}

export function cameraPoseFromCalibration(
  calibration: SensorCalibration,
  lookDistance = 12,
): WorldCameraPose | null {
  const inverseExtrinsic = invertRowMajor4(calibration.extrinsic);
  if (!inverseExtrinsic) return null;
  const inverseRect = calibration.rect ? invertRowMajor4(calibration.rect) : null;
  if (calibration.rect && !inverseRect) return null;

  const toWorld = (cx: number, cy: number, cz: number): THREE.Vector3 | null => {
    const p = new THREE.Vector4(cx, cy, cz, 1);
    if (inverseRect) p.applyMatrix4(inverseRect);
    p.applyMatrix4(inverseExtrinsic);
    if (![p.x, p.y, p.z, p.w].every(Number.isFinite) || Math.abs(p.w) <= INVERSE_EPSILON) {
      return null;
    }
    return new THREE.Vector3(p.x / p.w, p.y / p.w, p.z / p.w);
  };

  const dist = Number.isFinite(lookDistance) && lookDistance > 0 ? lookDistance : 12;
  const origin = toWorld(0, 0, 0);
  const ahead = toWorld(0, 0, dist);
  if (!origin || !ahead) return null;

  return {
    position: [origin.x, origin.y, origin.z],
    target: [ahead.x, ahead.y, ahead.z],
    up: [0, 0, 1],
  };
}

export interface NormalizedBbox2D {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BboxResidual {
  iou: number;
  maxEdgePx: number;
}

const NEAR_PLANE_Z = 0.1;

function clampScalar(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function worldToCameraSpace(
  point: THREE.Vector3,
  calibration: SensorCalibration,
): readonly [number, number, number] {
  let cam = matVec(calibration.extrinsic, [point.x, point.y, point.z, 1], 4);
  if (calibration.rect) {
    cam = matVec(calibration.rect, cam, 4);
  }
  return [cam[0], cam[1], cam[2]];
}

function projectCameraSpacePoint(
  point: readonly [number, number, number],
  intrinsic: readonly number[],
): readonly [number, number] | null {
  const uvw = matVec(intrinsic, point, 3);
  const w = uvw[2];
  if (!Number.isFinite(w) || w <= 0) return null;
  const u = uvw[0] / w;
  const v = uvw[1] / w;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return [u, v];
}

export function projectBoxToNormalizedBbox(
  psr: {
    center: readonly [number, number, number];
    size: readonly [number, number, number];
    rotation: readonly [number, number, number];
  },
  calibration: SensorCalibration,
  imageWidth: number,
  imageHeight: number,
): NormalizedBbox2D | null {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 1 ||
    imageHeight <= 1
  ) {
    return null;
  }
  const corners = psrToCorners(psr.center, psr.size, psr.rotation);
  const cameraCorners = corners.map((corner) => worldToCameraSpace(corner, calibration));
  const candidates: Array<readonly [number, number, number]> = cameraCorners.filter(
    (point) => point[2] >= NEAR_PLANE_Z,
  );
  for (const [startIndex, endIndex] of BOX_EDGES) {
    const start = cameraCorners[startIndex];
    const end = cameraCorners[endIndex];
    const startFront = start[2] >= NEAR_PLANE_Z;
    const endFront = end[2] >= NEAR_PLANE_Z;
    if (startFront === endFront) continue;
    const denom = end[2] - start[2];
    if (Math.abs(denom) <= INVERSE_EPSILON) continue;
    const ratio = (NEAR_PLANE_Z - start[2]) / denom;
    candidates.push([
      start[0] + ratio * (end[0] - start[0]),
      start[1] + ratio * (end[1] - start[1]),
      NEAR_PLANE_Z,
    ]);
  }
  if (candidates.length === 0) return null;

  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let projectedCount = 0;
  for (const point of candidates) {
    const pixel = projectCameraSpacePoint(point, calibration.intrinsic);
    if (!pixel) continue;
    projectedCount += 1;
    if (pixel[0] < minU) minU = pixel[0];
    if (pixel[1] < minV) minV = pixel[1];
    if (pixel[0] > maxU) maxU = pixel[0];
    if (pixel[1] > maxV) maxV = pixel[1];
  }
  if (projectedCount === 0) return null;
  const rawArea = Math.max(0, maxU - minU) * Math.max(0, maxV - minV);
  if (rawArea <= 1e-9) return null;

  const right = imageWidth - 1;
  const bottom = imageHeight - 1;
  const x0 = clampScalar(minU, 0, right);
  const y0 = clampScalar(minV, 0, bottom);
  const x1 = clampScalar(maxU, 0, right);
  const y1 = clampScalar(maxV, 0, bottom);
  const clippedArea = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  if (clippedArea <= 1e-9) return null;

  return {
    x: x0 / imageWidth,
    y: y0 / imageHeight,
    w: (x1 - x0) / imageWidth,
    h: (y1 - y0) / imageHeight,
  };
}

export function computeBboxResidual(
  manual: NormalizedBbox2D,
  projected: NormalizedBbox2D,
  imageWidth: number,
  imageHeight: number,
): BboxResidual {
  const m0 = manual.x * imageWidth;
  const m1 = manual.y * imageHeight;
  const m2 = (manual.x + manual.w) * imageWidth;
  const m3 = (manual.y + manual.h) * imageHeight;
  const p0 = projected.x * imageWidth;
  const p1 = projected.y * imageHeight;
  const p2 = (projected.x + projected.w) * imageWidth;
  const p3 = (projected.y + projected.h) * imageHeight;

  const ix0 = Math.max(m0, p0);
  const iy0 = Math.max(m1, p1);
  const ix1 = Math.min(m2, p2);
  const iy1 = Math.min(m3, p3);
  const intersection = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const areaM = Math.max(0, m2 - m0) * Math.max(0, m3 - m1);
  const areaP = Math.max(0, p2 - p0) * Math.max(0, p3 - p1);
  const union = areaM + areaP - intersection;
  const maxEdgePx = Math.max(
    Math.abs(m0 - p0),
    Math.abs(m1 - p1),
    Math.abs(m2 - p2),
    Math.abs(m3 - p3),
  );
  return {
    iou: union > 1e-9 ? intersection / union : 0,
    maxEdgePx,
  };
}

function boundsFromPointList(
  points: ReadonlyArray<readonly [number, number]>,
): NormalizedBbox2D | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return {
    x: minX,
    y: minY,
    w: Math.max(0, maxX - minX),
    h: Math.max(0, maxY - minY),
  };
}

export function normalizedBboxFromGeometry(geometry: Geometry): NormalizedBbox2D | null {
  switch (geometry.type) {
    case "bbox":
      return { x: geometry.x, y: geometry.y, w: geometry.w, h: geometry.h };
    case "rotated_bbox": {
      const rad = (geometry.angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const hw = geometry.w / 2;
      const hh = geometry.h / 2;
      const corners: Array<readonly [number, number]> = [
        [geometry.cx - hw * cos + hh * sin, geometry.cy - hw * sin - hh * cos],
        [geometry.cx + hw * cos + hh * sin, geometry.cy + hw * sin - hh * cos],
        [geometry.cx + hw * cos - hh * sin, geometry.cy + hw * sin + hh * cos],
        [geometry.cx - hw * cos - hh * sin, geometry.cy - hw * sin + hh * cos],
      ];
      return boundsFromPointList(corners);
    }
    case "polygon":
    case "polyline":
      return boundsFromPointList(geometry.points);
    case "multi_polygon": {
      const allPoints: Array<readonly [number, number]> = [];
      for (const poly of geometry.polygons) {
        for (const pt of poly.points) allPoints.push(pt);
      }
      return boundsFromPointList(allPoints);
    }
    case "keypoint": {
      const visible = geometry.points.filter((pt) => pt.v > 0).map((pt) => [pt.x, pt.y] as const);
      return boundsFromPointList(visible);
    }
    default:
      return null;
  }
}
