import * as THREE from "three";
import { PCDLoader } from "three/examples/jsm/loaders/PCDLoader.js";

import { applyConventionToPositions, type LidarAxisConvention } from "./axisConvention";
import {
  parseBinPointCloud,
  parseLasPointCloud,
  parsePlyPointCloud,
  PointCloudFormatDecodeError,
  type PointCloudFormat,
} from "./pointcloudDecoders";
import { canUseLegacyPcdLoader, parsePcdPositionsFast, PcdDecodeError } from "./pcdParser";

export type PointCloudColorMode = "height" | "intensity" | "distance" | "native_rgb" | "camera_rgb";

export interface PointCloudOverviewBox {
  center: readonly [number, number, number];
  size: readonly [number, number, number];
  rotation: readonly [number, number, number];
}

export interface DecodedPointCloudFrame {
  positions: Float32Array;
  heightColors: Float32Array;
  intensities: Float32Array | null;
  nativeRgb: Float32Array | null;
  totalPoints: number;
  renderedPoints: number;
  decimateStride: number;
  viewCenter: [number, number, number];
  viewRadius: number;
  groundZ: number;
  zMin: number;
  zMax: number;
  overviewBox?: PointCloudOverviewBox | null;
}

const OVERVIEW_MIN_XY_SPAN = 8;
const OVERVIEW_MAX_XY_SPAN = 80;
const OVERVIEW_MIN_Z_SPAN = 3;
const OVERVIEW_MAX_Z_SPAN = 40;

function clampOverviewSpan(span: number, min: number, max: number): number {
  if (!Number.isFinite(span)) return min;
  return Math.min(max, Math.max(min, span));
}

export function buildTriViewOverviewBoxFromBounds(
  min: readonly [number, number, number],
  max: readonly [number, number, number],
): PointCloudOverviewBox | null {
  if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return null;
  return {
    center: [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5],
    size: [
      clampOverviewSpan((max[0] - min[0]) * 1.08, OVERVIEW_MIN_XY_SPAN, OVERVIEW_MAX_XY_SPAN),
      clampOverviewSpan((max[1] - min[1]) * 1.08, OVERVIEW_MIN_XY_SPAN, OVERVIEW_MAX_XY_SPAN),
      clampOverviewSpan((max[2] - min[2]) * 1.15, OVERVIEW_MIN_Z_SPAN, OVERVIEW_MAX_Z_SPAN),
    ],
    rotation: [0, 0, 0],
  };
}

export function computeTriViewOverviewBox(
  positions: Float32Array,
  pointCount = Math.floor(positions.length / 3),
): PointCloudOverviewBox | null {
  const count = Math.min(pointCount, Math.floor(positions.length / 3));
  if (count <= 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    const x = positions[i3];
    const y = positions[i3 + 1];
    const z = positions[i3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ)) return null;
  const rx = computeQuantileRange((i) => positions[i * 3], count, minX, maxX, 0.03, 0.97);
  const ry = computeQuantileRange((i) => positions[i * 3 + 1], count, minY, maxY, 0.03, 0.97);
  const rz = computeQuantileRange((i) => positions[i * 3 + 2], count, minZ, maxZ, 0.02, 0.98);
  return buildTriViewOverviewBoxFromBounds([rx.lo, ry.lo, rz.lo], [rx.hi, ry.hi, rz.hi]);
}

const LUT_SIZE = 256;

const HEIGHT_LUT = (() => {
  const lut = new Float32Array(LUT_SIZE * 3);
  const color = new THREE.Color();
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const t = i / (LUT_SIZE - 1);
    color.setHSL(0.62 - 0.62 * t, 0.85, 0.45 + 0.15 * t);
    lut[i * 3] = color.r;
    lut[i * 3 + 1] = color.g;
    lut[i * 3 + 2] = color.b;
  }
  return lut;
})();

const INTENSITY_LUT = (() => {
  const lut = new Float32Array(LUT_SIZE * 3);
  const color = new THREE.Color();
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const t = i / (LUT_SIZE - 1);
    const hue = 0.72 - 0.58 * t;
    const sat = 0.55 + 0.35 * Math.sin(t * Math.PI);
    const light = 0.18 + 0.72 * t;
    color.setHSL(hue, sat, light);
    lut[i * 3] = color.r;
    lut[i * 3 + 1] = color.g;
    lut[i * 3 + 2] = color.b;
  }
  return lut;
})();

const DISTANCE_LUT = (() => {
  const lut = new Float32Array(LUT_SIZE * 3);
  const color = new THREE.Color();
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const t = i / (LUT_SIZE - 1);
    color.setHSL(0.55 - 0.52 * t, 0.82, 0.55 - 0.1 * t);
    lut[i * 3] = color.r;
    lut[i * 3 + 1] = color.g;
    lut[i * 3 + 2] = color.b;
  }
  return lut;
})();

const QUANTILE_BINS = 256;
const GROUND_HISTOGRAM_BINS = 128;

export function computeQuantileRange(
  readValue: (index: number) => number,
  count: number,
  rawMin: number,
  rawMax: number,
  lowQuantile = 0.02,
  highQuantile = 0.98,
): { lo: number; hi: number } {
  const span = rawMax - rawMin;
  if (count < 20 || !Number.isFinite(span) || span <= 1e-6) {
    return { lo: rawMin, hi: rawMax };
  }
  const hist = new Uint32Array(QUANTILE_BINS);
  const scale = (QUANTILE_BINS - 1) / span;
  for (let i = 0; i < count; i += 1) {
    const val = readValue(i);
    let bin = ((val - rawMin) * scale) | 0;
    if (bin < 0) bin = 0;
    else if (bin >= QUANTILE_BINS) bin = QUANTILE_BINS - 1;
    hist[bin] += 1;
  }
  const lowTarget = Math.floor(count * lowQuantile);
  const highTarget = Math.ceil(count * highQuantile);
  let acc = 0;
  let loBin = 0;
  let hiBin = QUANTILE_BINS - 1;
  let foundLo = false;
  for (let b = 0; b < QUANTILE_BINS; b += 1) {
    acc += hist[b];
    if (!foundLo && acc >= lowTarget) {
      loBin = b;
      foundLo = true;
    }
    if (acc >= highTarget) {
      hiBin = b;
      break;
    }
  }
  if (hiBin <= loBin) {
    return { lo: rawMin, hi: rawMax };
  }
  return {
    lo: rawMin + (loBin / (QUANTILE_BINS - 1)) * span,
    hi: rawMin + (hiBin / (QUANTILE_BINS - 1)) * span,
  };
}

function mapScalarToLut(
  readValue: (index: number) => number,
  count: number,
  lo: number,
  hi: number,
  lut: Float32Array,
): Float32Array {
  const colors = new Float32Array(count * 3);
  const span = hi - lo;
  const lutScale = span > 1e-6 ? (LUT_SIZE - 1) / span : 0;
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    let idx = ((readValue(i) - lo) * lutScale + 0.5) | 0;
    if (idx < 0) idx = 0;
    else if (idx >= LUT_SIZE) idx = LUT_SIZE - 1;
    const l3 = idx * 3;
    colors[i3] = lut[l3];
    colors[i3 + 1] = lut[l3 + 1];
    colors[i3 + 2] = lut[l3 + 2];
  }
  return colors;
}

export function computePointCloudModeColors(
  mode: Exclude<PointCloudColorMode, "camera_rgb">,
  frame: {
    positions: Float32Array;
    heightColors: Float32Array;
    intensities: Float32Array | null;
    nativeRgb: Float32Array | null;
  },
): Float32Array | null {
  const count = Math.floor(frame.positions.length / 3);
  if (count === 0) return new Float32Array(0);
  if (mode === "height") return frame.heightColors;
  if (mode === "native_rgb") return frame.nativeRgb;
  if (mode === "intensity") {
    const intensities = frame.intensities;
    if (!intensities || intensities.length < count) return null;
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const v = intensities[i];
      if (!Number.isFinite(v)) continue;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null;
    const { lo, hi } = computeQuantileRange((i) => intensities[i], count, minVal, maxVal);
    return mapScalarToLut((i) => intensities[i], count, lo, hi, INTENSITY_LUT);
  }

  let minDist = Infinity;
  let maxDist = -Infinity;
  const distances = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    const d = Math.hypot(frame.positions[i3], frame.positions[i3 + 1]);
    distances[i] = d;
    if (d < minDist) minDist = d;
    if (d > maxDist) maxDist = d;
  }
  const { lo, hi } = computeQuantileRange((i) => distances[i], count, minDist, maxDist);
  return mapScalarToLut((i) => distances[i], count, lo, hi, DISTANCE_LUT);
}

function finalizePointCloudMetricsAndColors(positions: Float32Array): {
  heightColors: Float32Array;
  viewCenter: [number, number, number];
  viewRadius: number;
  groundZ: number;
  zMin: number;
  zMax: number;
  overviewBox: PointCloudOverviewBox | null;
} {
  const count = Math.floor(positions.length / 3);
  if (count === 0) {
    return {
      heightColors: new Float32Array(0),
      viewCenter: [0, 0, 0],
      viewRadius: 10,
      groundZ: 0,
      zMin: -5,
      zMax: 10,
      overviewBox: null,
    };
  }

  let sx = 0;
  let sy = 0;
  let sz = 0;
  let sxx = 0;
  let syy = 0;
  let szz = 0;
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    const x = positions[i3];
    const y = positions[i3 + 1];
    const z = positions[i3 + 2];
    sx += x;
    sy += y;
    sz += z;
    sxx += x * x;
    syy += y * y;
    szz += z * z;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
    if (z < zMin) zMin = z;
    if (z > zMax) zMax = z;
  }

  const mx = sx / count;
  const my = sy / count;
  const mz = sz / count;
  const sdX = Math.sqrt(Math.max(sxx / count - mx * mx, 0));
  const sdY = Math.sqrt(Math.max(syy / count - my * my, 0));
  const sdZ = Math.sqrt(Math.max(szz / count - mz * mz, 0));
  const viewRadius = Math.max(2.5 * Math.max(sdX, sdY, sdZ), 5);

  const { lo: zLo, hi: zHi } = computeQuantileRange((i) => positions[i * 3 + 2], count, zMin, zMax);
  const heightColors = mapScalarToLut((i) => positions[i * 3 + 2], count, zLo, zHi, HEIGHT_LUT);

  const rx = computeQuantileRange((i) => positions[i * 3], count, xMin, xMax, 0.03, 0.97);
  const ry = computeQuantileRange((i) => positions[i * 3 + 1], count, yMin, yMax, 0.03, 0.97);
  const overviewBox = buildTriViewOverviewBoxFromBounds([rx.lo, ry.lo, zLo], [rx.hi, ry.hi, zHi]);

  const rawSpan = zMax - zMin;
  let groundZ = zMin;
  if (rawSpan > 1e-4) {
    const binScale = GROUND_HISTOGRAM_BINS / rawSpan;
    const hist = new Uint32Array(GROUND_HISTOGRAM_BINS);
    for (let i = 0; i < count; i += 1) {
      let bin = ((positions[i * 3 + 2] - zMin) * binScale) | 0;
      if (bin < 0) bin = 0;
      else if (bin >= GROUND_HISTOGRAM_BINS) bin = GROUND_HISTOGRAM_BINS - 1;
      hist[bin] += 1;
    }
    let bestBin = 0;
    let bestCount = -1;
    const searchLimit = Math.ceil(GROUND_HISTOGRAM_BINS * 0.45);
    for (let b = 0; b < searchLimit; b += 1) {
      if (hist[b] > bestCount) {
        bestCount = hist[b];
        bestBin = b;
      }
    }
    groundZ = zMin + ((bestBin + 0.5) / GROUND_HISTOGRAM_BINS) * rawSpan;
  }

  return {
    heightColors,
    viewCenter: [mx, my, mz],
    viewRadius,
    groundZ,
    zMin,
    zMax,
    overviewBox,
  };
}

export function decodePointCloudFrame(
  buffer: ArrayBuffer,
  convention: LidarAxisConvention,
  decimateThreshold: number,
  format: PointCloudFormat = "pcd",
  binLayout?: string | null,
): DecodedPointCloudFrame {
  let positions: Float32Array;
  let intensities: Float32Array | null = null;
  let nativeRgb: Float32Array | null = null;
  let totalPoints: number;
  let renderedPoints: number;
  let decimateStride: number;

  if (format === "ply") {
    const parsed = parsePlyPointCloud(buffer, decimateThreshold);
    positions = parsed.positions;
    intensities = parsed.intensities;
    nativeRgb = parsed.nativeRgb;
    totalPoints = parsed.totalPoints;
    renderedPoints = parsed.renderedPoints;
    decimateStride = parsed.decimateStride;
  } else if (format === "bin") {
    const parsed = parseBinPointCloud(buffer, binLayout, decimateThreshold);
    positions = parsed.positions;
    intensities = parsed.intensities;
    nativeRgb = parsed.nativeRgb;
    totalPoints = parsed.totalPoints;
    renderedPoints = parsed.renderedPoints;
    decimateStride = parsed.decimateStride;
  } else if (format === "las") {
    const parsed = parseLasPointCloud(buffer, decimateThreshold);
    positions = parsed.positions;
    intensities = parsed.intensities;
    nativeRgb = parsed.nativeRgb;
    totalPoints = parsed.totalPoints;
    renderedPoints = parsed.renderedPoints;
    decimateStride = parsed.decimateStride;
  } else if (format === "laz") {
    throw new PointCloudFormatDecodeError(
      "LAZ compressed point cloud requires a LAZ decompressor codec",
      "point_cloud_format_unsupported",
    );
  } else {
    const fast = parsePcdPositionsFast(buffer, decimateThreshold);
    if (fast) {
      positions = fast.positions;
      intensities = fast.intensities;
      nativeRgb = fast.nativeRgb;
      totalPoints = fast.totalPoints;
      renderedPoints = fast.renderedPoints;
      decimateStride = fast.decimateStride;
    } else {
      if (!canUseLegacyPcdLoader(buffer)) {
        throw new PcdDecodeError("Unsupported PCD header or data format");
      }
      const loaded = new PCDLoader().parse(buffer);
      const sourceGeometry = loaded.geometry;
      const sourcePosition = sourceGeometry.getAttribute("position") as THREE.BufferAttribute;
      totalPoints = sourcePosition.count;
      decimateStride =
        totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
      renderedPoints = decimateStride > 1 ? Math.floor(totalPoints / decimateStride) : totalPoints;
      positions = new Float32Array(renderedPoints * 3);
      for (let i = 0, j = 0; i < totalPoints && j < renderedPoints; i += decimateStride, j += 1) {
        positions[j * 3] = sourcePosition.getX(i);
        positions[j * 3 + 1] = sourcePosition.getY(i);
        positions[j * 3 + 2] = sourcePosition.getZ(i);
      }
      sourceGeometry.dispose();
    }
  }

  applyConventionToPositions(positions, convention);
  const { heightColors, viewCenter, viewRadius, groundZ, zMin, zMax, overviewBox } =
    finalizePointCloudMetricsAndColors(positions);
  return {
    positions,
    heightColors,
    intensities,
    nativeRgb,
    totalPoints,
    renderedPoints,
    decimateStride,
    viewCenter,
    viewRadius,
    groundZ,
    zMin,
    zMax,
    overviewBox,
  };
}
