import * as THREE from "three";
import { PCDLoader } from "three/examples/jsm/loaders/PCDLoader.js";

import { applyConventionToPositions, type LidarAxisConvention } from "./axisConvention";
import { parsePcdPositionsFast } from "./pcdParser";

export interface DecodedPointCloudFrame {
  positions: Float32Array;
  heightColors: Float32Array;
  totalPoints: number;
  renderedPoints: number;
  decimateStride: number;
  viewCenter: [number, number, number];
  viewRadius: number;
  groundZ: number;
}

const HEIGHT_LUT_SIZE = 256;
const HEIGHT_LUT = (() => {
  const lut = new Float32Array(HEIGHT_LUT_SIZE * 3);
  const color = new THREE.Color();
  for (let i = 0; i < HEIGHT_LUT_SIZE; i += 1) {
    const t = i / (HEIGHT_LUT_SIZE - 1);
    color.setHSL(0.62 - 0.62 * t, 0.85, 0.45 + 0.15 * t);
    lut[i * 3] = color.r;
    lut[i * 3 + 1] = color.g;
    lut[i * 3 + 2] = color.b;
  }
  return lut;
})();

const GROUND_HISTOGRAM_BINS = 128;

function finalizePointCloudMetricsAndColors(positions: Float32Array): {
  heightColors: Float32Array;
  viewCenter: [number, number, number];
  viewRadius: number;
  groundZ: number;
} {
  const count = Math.floor(positions.length / 3);
  const colors = new Float32Array(count * 3);
  if (count === 0) {
    return {
      heightColors: colors,
      viewCenter: [0, 0, 0],
      viewRadius: 10,
      groundZ: 0,
    };
  }

  let sx = 0;
  let sy = 0;
  let sz = 0;
  let sxx = 0;
  let syy = 0;
  let szz = 0;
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

  const rawSpan = zMax - zMin;
  const invSpan = rawSpan > 0 ? 1 / rawSpan : 0;
  const lutScale = (HEIGHT_LUT_SIZE - 1) * invSpan;
  const binScale = GROUND_HISTOGRAM_BINS * invSpan;
  const hist = new Uint32Array(GROUND_HISTOGRAM_BINS);
  const lut = HEIGHT_LUT;

  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    const dz = positions[i3 + 2] - zMin;
    let lutIdx = (dz * lutScale + 0.5) | 0;
    if (lutIdx < 0) lutIdx = 0;
    else if (lutIdx >= HEIGHT_LUT_SIZE) lutIdx = HEIGHT_LUT_SIZE - 1;
    const l3 = lutIdx * 3;
    colors[i3] = lut[l3];
    colors[i3 + 1] = lut[l3 + 1];
    colors[i3 + 2] = lut[l3 + 2];

    let bin = (dz * binScale) | 0;
    if (bin < 0) bin = 0;
    else if (bin >= GROUND_HISTOGRAM_BINS) bin = GROUND_HISTOGRAM_BINS - 1;
    hist[bin] += 1;
  }

  let groundZ = zMin;
  if (rawSpan > 1e-4) {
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
    heightColors: colors,
    viewCenter: [mx, my, mz],
    viewRadius,
    groundZ,
  };
}

export function decodePointCloudFrame(
  buffer: ArrayBuffer,
  convention: LidarAxisConvention,
  decimateThreshold: number,
): DecodedPointCloudFrame {
  const fast = parsePcdPositionsFast(buffer, decimateThreshold);
  let positions: Float32Array;
  let totalPoints: number;
  let renderedPoints: number;
  let decimateStride: number;

  if (fast) {
    positions = fast.positions;
    totalPoints = fast.totalPoints;
    renderedPoints = fast.renderedPoints;
    decimateStride = fast.decimateStride;
  } else {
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

  applyConventionToPositions(positions, convention);
  const { heightColors, viewCenter, viewRadius, groundZ } =
    finalizePointCloudMetricsAndColors(positions);
  return {
    positions,
    heightColors,
    totalPoints,
    renderedPoints,
    decimateStride,
    viewCenter,
    viewRadius,
    groundZ,
  };
}
