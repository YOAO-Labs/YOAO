import * as THREE from "three";
import * as d from "typegpu/data";
import type { LidarAxisConvention } from "../stages/three-d/geometry/axisConvention";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE, GPU_SHADER_STAGE } from "./schemas";
import {
  SHARED_POINT_POSITION_BYTES_PER_POINT,
  unpackVec4PositionsToXyz,
} from "./sharedPointPositionBuffer";

export type AapPointCloudAttribute = "xyz" | "intensity" | "rgb";

export type AapOctreeNodeBoundsTuple = readonly [number, number, number, number, number, number];

export interface AapPointCloudLodNodeV1 {
  readonly id: string;
  readonly parent: string | null;
  readonly depth: number;
  readonly point_count: number;
  readonly spacing: number;
  readonly bounds: AapOctreeNodeBoundsTuple;
  readonly byte_offset: number;
  readonly byte_length: number;
}

export interface AapPointCloudLodChunkFileV1 {
  readonly content_id: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly url?: string;
}

export interface AapPointCloudLodManifestV1 {
  readonly schema_version: "aap-pointcloud-lod/v1";
  readonly generation: number;
  readonly source_fingerprint: string;
  readonly total_points: number;
  readonly axis_convention: LidarAxisConvention;
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly attributes: readonly AapPointCloudAttribute[];
  readonly node_format: "aap-pcnode-packed-v1";
  readonly chunk_file: AapPointCloudLodChunkFileV1;
  readonly nodes: readonly AapPointCloudLodNodeV1[];
}

export interface PackedOctreeNodeByteLayout {
  readonly pointCount: number;
  readonly xyzByteOffset: number;
  readonly xyzByteLength: number;
  readonly intensityByteOffset: number;
  readonly intensityByteLength: number;
  readonly rgbByteOffset: number;
  readonly rgbByteLength: number;
  readonly totalByteLength: number;
}

export interface EncodePackedOctreeNodeInput {
  readonly positions: Float32Array;
  readonly bounds: AapOctreeNodeBoundsTuple;
  readonly intensities?: Float32Array | null;
  readonly nativeRgb?: Float32Array | null;
}

export interface UnpackedOctreeNodeData {
  readonly pointCount: number;
  readonly positions: Float32Array;
  readonly heightColors: Float32Array;
  readonly intensities: Float32Array | null;
  readonly nativeRgb: Float32Array | null;
}

export interface OctreeTriViewFocusBox {
  readonly center: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  readonly margin: number;
}

export interface OctreeNodeSelectionParams {
  readonly manifest: AapPointCloudLodManifestV1;
  readonly viewProjMatrix: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly viewportHeightPx: number;
  readonly projScaleY: number;
  readonly pointBudget: number;
  readonly triViewBox?: OctreeTriViewFocusBox | null;
  readonly minSsePx?: number;
}

export interface OctreeNodeSelectionResult {
  readonly selectedNodes: readonly AapPointCloudLodNodeV1[];
  readonly totalSelectedPoints: number;
  readonly triViewLeafIds: ReadonlySet<string>;
  readonly culledCount: number;
}

export const OctreeUnpackUniformsSchema = d.struct({
  boundsMin: d.vec3f,
  pointCount: d.u32,
  boundsSpan: d.vec3f,
  flags: d.u32,
  byteOffsets: d.vec4u,
  zRange: d.vec2f,
  maxOutPoints: d.u32,
  workgroupCols: d.u32,
  vpCol0: d.vec4f,
  vpCol1: d.vec4f,
  vpCol2: d.vec4f,
  vpCol3: d.vec4f,
});

export type OctreeUnpackUniformsInput = d.InferInput<typeof OctreeUnpackUniformsSchema>;

const LUT_SIZE = 256;

const OCTREE_HEIGHT_LUT_VEC4 = (() => {
  const lut = new Float32Array(LUT_SIZE * 4);
  const color = new THREE.Color();
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const t = i / (LUT_SIZE - 1);
    color.setHSL(0.62 - 0.62 * t, 0.85, 0.45 + 0.15 * t);
    lut[i * 4] = color.r;
    lut[i * 4 + 1] = color.g;
    lut[i * 4 + 2] = color.b;
    lut[i * 4 + 3] = 1;
  }
  return lut;
})();

function align4(bytes: number): number {
  return Math.ceil(bytes / 4) * 4;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseVec3Tuple(value: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  if (!isFiniteNumber(value[0]) || !isFiniteNumber(value[1]) || !isFiniteNumber(value[2])) {
    return null;
  }
  return [value[0], value[1], value[2]];
}

function parseBounds6Tuple(value: unknown): AapOctreeNodeBoundsTuple | null {
  if (!Array.isArray(value) || value.length !== 6) return null;
  for (let i = 0; i < 6; i += 1) {
    if (!isFiniteNumber(value[i])) return null;
  }
  return [
    value[0] as number,
    value[1] as number,
    value[2] as number,
    value[3] as number,
    value[4] as number,
    value[5] as number,
  ];
}

function isValidAxisConvention(value: unknown): value is LidarAxisConvention {
  return (
    value === "iso_8855" ||
    value === "ego_x_forward" ||
    value === "kitti_velodyne" ||
    value === "nuscenes_lidar" ||
    value === "waymo_open" ||
    value === "argoverse2"
  );
}

export function parsePointCloudLodManifestV1(raw: unknown): AapPointCloudLodManifestV1 | null {
  if (!isRecord(raw)) return null;
  if (raw.schema_version !== "aap-pointcloud-lod/v1") return null;
  if (raw.node_format !== "aap-pcnode-packed-v1") return null;
  if (!isNonNegativeInt(raw.generation) || raw.generation < 1) return null;
  if (typeof raw.source_fingerprint !== "string" || raw.source_fingerprint.length === 0) {
    return null;
  }
  if (!isNonNegativeInt(raw.total_points)) return null;
  if (!isValidAxisConvention(raw.axis_convention)) return null;
  const axisConvention = raw.axis_convention;

  if (!isRecord(raw.bounds)) return null;
  const minVec = parseVec3Tuple(raw.bounds.min);
  const maxVec = parseVec3Tuple(raw.bounds.max);
  if (!minVec || !maxVec || minVec.some((min, axis) => min > maxVec[axis])) return null;

  if (!Array.isArray(raw.attributes) || raw.attributes.length === 0) return null;
  const attributes: AapPointCloudAttribute[] = [];
  for (const attr of raw.attributes) {
    if (attr === "xyz" || attr === "intensity" || attr === "rgb") {
      if (!attributes.includes(attr)) attributes.push(attr);
    } else {
      return null;
    }
  }
  if (!attributes.includes("xyz")) return null;

  if (!isRecord(raw.chunk_file)) return null;
  if (
    typeof raw.chunk_file.content_id !== "string" ||
    typeof raw.chunk_file.sha256 !== "string" ||
    !isNonNegativeInt(raw.chunk_file.size_bytes)
  ) {
    return null;
  }
  const chunkUrl =
    typeof raw.chunk_file.url === "string" && raw.chunk_file.url.length > 0
      ? raw.chunk_file.url
      : undefined;

  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) return null;
  const nodes: AapPointCloudLodNodeV1[] = [];
  const ids = new Set<string>();
  for (const item of raw.nodes) {
    if (!isRecord(item)) return null;
    if (typeof item.id !== "string" || item.id.length === 0 || ids.has(item.id)) return null;
    ids.add(item.id);
    if (item.parent !== null && typeof item.parent !== "string") return null;
    if (
      !isNonNegativeInt(item.depth) ||
      !isNonNegativeInt(item.point_count) ||
      !isFiniteNumber(item.spacing) ||
      item.spacing < 0 ||
      !isNonNegativeInt(item.byte_offset) ||
      !isNonNegativeInt(item.byte_length) ||
      item.byte_offset > raw.chunk_file.size_bytes - item.byte_length
    ) {
      return null;
    }
    const nodeBounds = parseBounds6Tuple(item.bounds);
    if (
      !nodeBounds ||
      nodeBounds[0] > nodeBounds[3] ||
      nodeBounds[1] > nodeBounds[4] ||
      nodeBounds[2] > nodeBounds[5]
    ) {
      return null;
    }
    nodes.push({
      id: item.id,
      parent: item.parent,
      depth: item.depth,
      point_count: item.point_count,
      spacing: item.spacing,
      bounds: nodeBounds,
      byte_offset: item.byte_offset,
      byte_length: item.byte_length,
    });
  }

  return {
    schema_version: "aap-pointcloud-lod/v1",
    generation: raw.generation,
    source_fingerprint: raw.source_fingerprint,
    total_points: raw.total_points,
    axis_convention: axisConvention,
    bounds: { min: minVec, max: maxVec },
    attributes,
    node_format: "aap-pcnode-packed-v1",
    chunk_file: {
      content_id: raw.chunk_file.content_id,
      sha256: raw.chunk_file.sha256,
      size_bytes: raw.chunk_file.size_bytes,
      ...(chunkUrl ? { url: chunkUrl } : {}),
    },
    nodes,
  };
}

export function octreeNodeOpfsCacheKey(
  manifest: Pick<AapPointCloudLodManifestV1, "source_fingerprint" | "generation" | "chunk_file">,
  nodeId: string,
): string {
  return `aap-pcnode-v1:${manifest.source_fingerprint}:g${manifest.generation}:${manifest.chunk_file.sha256}:${nodeId}`;
}

export function computePackedOctreeNodeByteLayout(
  pointCount: number,
  hasIntensity: boolean,
  hasRgb: boolean,
): PackedOctreeNodeByteLayout {
  const safeCount = Math.max(0, Math.floor(pointCount));
  const xyzByteOffset = 0;
  const xyzByteLength = safeCount * 6;
  const intensityByteOffset = align4(xyzByteLength);
  const intensityByteLength = hasIntensity ? safeCount : 0;
  const rgbByteOffset = intensityByteOffset + align4(intensityByteLength);
  const rgbByteLength = hasRgb ? safeCount * 3 : 0;
  const totalByteLength = rgbByteOffset + align4(rgbByteLength);
  return {
    pointCount: safeCount,
    xyzByteOffset,
    xyzByteLength,
    intensityByteOffset,
    intensityByteLength,
    rgbByteOffset,
    rgbByteLength,
    totalByteLength,
  };
}

function quantizeCoordU16(value: number, minVal: number, span: number): number {
  if (span <= 1e-12) return 0;
  const norm = (value - minVal) / span;
  const scaled = Math.round(norm * 65535);
  return scaled < 0 ? 0 : scaled > 65535 ? 65535 : scaled;
}

function clampByte(norm: number): number {
  const scaled = Math.round(norm * 255);
  return scaled < 0 ? 0 : scaled > 255 ? 255 : scaled;
}

export function encodePackedOctreeNodeV1(input: EncodePackedOctreeNodeInput): Uint8Array {
  const pointCount = Math.floor(input.positions.length / 3);
  const hasIntensity = Boolean(input.intensities && input.intensities.length >= pointCount);
  const hasRgb = Boolean(input.nativeRgb && input.nativeRgb.length >= pointCount * 3);
  const layout = computePackedOctreeNodeByteLayout(pointCount, hasIntensity, hasRgb);
  const out = new Uint8Array(Math.max(4, layout.totalByteLength));
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  const [minX, minY, minZ, maxX, maxY, maxZ] = input.bounds;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;

  for (let i = 0; i < pointCount; i += 1) {
    const i3 = i * 3;
    const qx = quantizeCoordU16(input.positions[i3], minX, spanX);
    const qy = quantizeCoordU16(input.positions[i3 + 1], minY, spanY);
    const qz = quantizeCoordU16(input.positions[i3 + 2], minZ, spanZ);
    const byteOff = layout.xyzByteOffset + i * 6;
    view.setUint16(byteOff, qx, true);
    view.setUint16(byteOff + 2, qy, true);
    view.setUint16(byteOff + 4, qz, true);
  }

  if (hasIntensity && input.intensities) {
    for (let i = 0; i < pointCount; i += 1) {
      out[layout.intensityByteOffset + i] = clampByte(input.intensities[i]);
    }
  }

  if (hasRgb && input.nativeRgb) {
    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      const base = layout.rgbByteOffset + i3;
      out[base] = clampByte(input.nativeRgb[i3]);
      out[base + 1] = clampByte(input.nativeRgb[i3 + 1]);
      out[base + 2] = clampByte(input.nativeRgb[i3 + 2]);
    }
  }

  return out.subarray(0, layout.totalByteLength);
}

export function sampleOctreeHeightColor(
  z: number,
  zMin: number,
  invZSpan: number,
): [number, number, number] {
  const norm = invZSpan > 0 ? Math.max(0, Math.min(1, (z - zMin) * invZSpan)) : 0.5;
  const idx = Math.min(LUT_SIZE - 1, Math.max(0, Math.round(norm * (LUT_SIZE - 1)))) * 4;
  return [
    OCTREE_HEIGHT_LUT_VEC4[idx],
    OCTREE_HEIGHT_LUT_VEC4[idx + 1],
    OCTREE_HEIGHT_LUT_VEC4[idx + 2],
  ];
}

export function decodePackedOctreeNodeV1(
  bytes: Uint8Array,
  node: Pick<AapPointCloudLodNodeV1, "point_count" | "bounds">,
  attributes: readonly AapPointCloudAttribute[],
  globalZRange?: { readonly zMin: number; readonly zMax: number },
): UnpackedOctreeNodeData {
  const pointCount = node.point_count;
  const hasIntensity = attributes.includes("intensity");
  const hasRgb = attributes.includes("rgb");
  const layout = computePackedOctreeNodeByteLayout(pointCount, hasIntensity, hasRgb);
  if (bytes.byteLength < layout.xyzByteLength) {
    throw new Error(
      `Packed octree node truncated: expected at least ${layout.xyzByteLength} bytes, got ${bytes.byteLength}`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const positions = new Float32Array(pointCount * 3);
  const heightColors = new Float32Array(pointCount * 3);
  const intensities =
    hasIntensity && bytes.byteLength >= layout.intensityByteOffset + layout.intensityByteLength
      ? new Float32Array(pointCount)
      : null;
  const nativeRgb =
    hasRgb && bytes.byteLength >= layout.rgbByteOffset + layout.rgbByteLength
      ? new Float32Array(pointCount * 3)
      : null;

  const [minX, minY, minZ, maxX, maxY, maxZ] = node.bounds;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const invU16 = 1 / 65535;
  const zMin = globalZRange ? globalZRange.zMin : minZ;
  const zSpan = (globalZRange ? globalZRange.zMax : maxZ) - zMin;
  const invZSpan = zSpan > 1e-6 ? 1 / zSpan : 0;

  for (let i = 0; i < pointCount; i += 1) {
    const i3 = i * 3;
    const byteOff = layout.xyzByteOffset + i * 6;
    const qx = view.getUint16(byteOff, true);
    const qy = view.getUint16(byteOff + 2, true);
    const qz = view.getUint16(byteOff + 4, true);
    const px = minX + qx * invU16 * spanX;
    const py = minY + qy * invU16 * spanY;
    const pz = minZ + qz * invU16 * spanZ;
    positions[i3] = px;
    positions[i3 + 1] = py;
    positions[i3 + 2] = pz;

    const norm = invZSpan > 0 ? Math.max(0, Math.min(1, (pz - zMin) * invZSpan)) : 0.5;
    const lutIdx = Math.min(LUT_SIZE - 1, Math.max(0, Math.round(norm * (LUT_SIZE - 1)))) * 4;
    heightColors[i3] = OCTREE_HEIGHT_LUT_VEC4[lutIdx];
    heightColors[i3 + 1] = OCTREE_HEIGHT_LUT_VEC4[lutIdx + 1];
    heightColors[i3 + 2] = OCTREE_HEIGHT_LUT_VEC4[lutIdx + 2];
  }

  if (intensities) {
    const inv255 = 1 / 255;
    for (let i = 0; i < pointCount; i += 1) {
      intensities[i] = bytes[layout.intensityByteOffset + i] * inv255;
    }
  }

  if (nativeRgb) {
    const inv255 = 1 / 255;
    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      const base = layout.rgbByteOffset + i3;
      nativeRgb[i3] = bytes[base] * inv255;
      nativeRgb[i3 + 1] = bytes[base + 1] * inv255;
      nativeRgb[i3 + 2] = bytes[base + 2] * inv255;
    }
  }

  return {
    pointCount,
    positions,
    heightColors,
    intensities,
    nativeRgb,
  };
}

interface FrustumPlane4 {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly w: number;
}

function extractFrustumPlanes(vp: Float32Array): readonly FrustumPlane4[] {
  const m00 = vp[0],
    m01 = vp[4],
    m02 = vp[8],
    m03 = vp[12];
  const m10 = vp[1],
    m11 = vp[5],
    m12 = vp[9],
    m13 = vp[13];
  const m20 = vp[2],
    m21 = vp[6],
    m22 = vp[10],
    m23 = vp[14];
  const m30 = vp[3],
    m31 = vp[7],
    m32 = vp[11],
    m33 = vp[15];

  const makePlane = (nx: number, ny: number, nz: number, w: number): FrustumPlane4 => {
    const len = Math.hypot(nx, ny, nz);
    if (len <= 1e-12) return { nx: 0, ny: 0, nz: 0, w: 1 };
    const inv = 1 / len;
    return { nx: nx * inv, ny: ny * inv, nz: nz * inv, w: w * inv };
  };

  return [
    makePlane(m30 + m00, m31 + m01, m32 + m02, m33 + m03),
    makePlane(m30 - m00, m31 - m01, m32 - m02, m33 - m03),
    makePlane(m30 + m10, m31 + m11, m32 + m12, m33 + m13),
    makePlane(m30 - m10, m31 - m11, m32 - m12, m33 - m13),
    makePlane(m30 + m20, m31 + m21, m32 + m22, m33 + m23),
    makePlane(m30 - m20, m31 - m21, m32 - m22, m33 - m23),
  ];
}

function aabbIntersectsFrustum(
  bounds: AapOctreeNodeBoundsTuple,
  planes: readonly FrustumPlane4[],
): boolean {
  const [minX, minY, minZ, maxX, maxY, maxZ] = bounds;
  for (let i = 0; i < planes.length; i += 1) {
    const p = planes[i];
    const px = p.nx >= 0 ? maxX : minX;
    const py = p.ny >= 0 ? maxY : minY;
    const pz = p.nz >= 0 ? maxZ : minZ;
    if (p.nx * px + p.ny * py + p.nz * pz + p.w < 0) {
      return false;
    }
  }
  return true;
}

function aabbIntersectsTriViewFocus(
  bounds: AapOctreeNodeBoundsTuple,
  focus: OctreeTriViewFocusBox | null | undefined,
): boolean {
  if (!focus) return false;
  const halfDiag =
    Math.hypot(focus.size[0], focus.size[1], focus.size[2]) * 0.5 + Math.max(0, focus.margin) + 0.5;
  const fMinX = focus.center[0] - halfDiag;
  const fMaxX = focus.center[0] + halfDiag;
  const fMinY = focus.center[1] - halfDiag;
  const fMaxY = focus.center[1] + halfDiag;
  const fMinZ = focus.center[2] - halfDiag;
  const fMaxZ = focus.center[2] + halfDiag;
  return (
    bounds[3] >= fMinX &&
    bounds[0] <= fMaxX &&
    bounds[4] >= fMinY &&
    bounds[1] <= fMaxY &&
    bounds[5] >= fMinZ &&
    bounds[2] <= fMaxZ
  );
}

function distancePointToAabb(
  pos: readonly [number, number, number],
  bounds: AapOctreeNodeBoundsTuple,
): number {
  const cx = Math.max(bounds[0], Math.min(bounds[3], pos[0]));
  const cy = Math.max(bounds[1], Math.min(bounds[4], pos[1]));
  const cz = Math.max(bounds[2], Math.min(bounds[5], pos[2]));
  return Math.hypot(pos[0] - cx, pos[1] - cy, pos[2] - cz);
}

export function selectOctreeLodNodes(params: OctreeNodeSelectionParams): OctreeNodeSelectionResult {
  const { manifest, viewProjMatrix, cameraPosition, viewportHeightPx, projScaleY, pointBudget } =
    params;
  const minSsePx = params.minSsePx ?? 1.1;
  const safeBudget = Math.max(1, Math.floor(pointBudget));
  const planes = extractFrustumPlanes(viewProjMatrix);
  const parentIds = new Set<string>();
  for (const n of manifest.nodes) {
    if (n.parent !== null) parentIds.add(n.parent);
  }

  interface ScoredCandidate {
    readonly node: AapPointCloudLodNodeV1;
    readonly tier: number;
    readonly ssePx: number;
    readonly isLeaf: boolean;
    readonly triViewHit: boolean;
  }

  const roots: AapPointCloudLodNodeV1[] = [];
  const candidates: ScoredCandidate[] = [];
  let culledCount = 0;

  const effectiveProjPx = Math.max(1, Math.abs(projScaleY) * viewportHeightPx * 0.5);

  for (const node of manifest.nodes) {
    if (node.point_count <= 0) continue;
    if (node.depth === 0) {
      roots.push(node);
      continue;
    }
    const isLeaf = !parentIds.has(node.id);
    const triViewLeafHit = isLeaf && aabbIntersectsTriViewFocus(node.bounds, params.triViewBox);
    const inFrustum = aabbIntersectsFrustum(node.bounds, planes);
    if (!inFrustum && !triViewLeafHit) {
      culledCount += 1;
      continue;
    }
    const dist = distancePointToAabb(cameraPosition, node.bounds);
    const ssePx = (Math.max(0.01, node.spacing) * effectiveProjPx) / Math.max(0.25, dist);
    if (!triViewLeafHit && ssePx < minSsePx) {
      culledCount += 1;
      continue;
    }
    const tier = triViewLeafHit ? 2 : 1;
    candidates.push({ node, tier, ssePx, isLeaf, triViewHit: triViewLeafHit });
  }

  candidates.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (Math.abs(b.ssePx - a.ssePx) > 1e-4) return b.ssePx - a.ssePx;
    return a.node.depth - b.node.depth;
  });

  const selectedNodes: AapPointCloudLodNodeV1[] = [];
  const triViewLeafIds = new Set<string>();
  let totalSelectedPoints = 0;

  for (const root of roots) {
    if (selectedNodes.length === 0 || totalSelectedPoints + root.point_count <= safeBudget) {
      selectedNodes.push(root);
      totalSelectedPoints += root.point_count;
    }
  }

  for (const cand of candidates) {
    if (totalSelectedPoints + cand.node.point_count > safeBudget) continue;
    selectedNodes.push(cand.node);
    totalSelectedPoints += cand.node.point_count;
    if (cand.triViewHit && cand.isLeaf) {
      triViewLeafIds.add(cand.node.id);
    }
  }

  return {
    selectedNodes,
    totalSelectedPoints,
    triViewLeafIds,
    culledCount,
  };
}

export const OCTREE_UNPACK_CULL_WGSL = `
struct OctreeUnpackUniforms {
  boundsMin: vec3<f32>,
  pointCount: u32,
  boundsSpan: vec3<f32>,
  flags: u32,
  byteOffsets: vec4<u32>,
  zRange: vec2<f32>,
  maxOutPoints: u32,
  workgroupCols: u32,
  vpCol0: vec4<f32>,
  vpCol1: vec4<f32>,
  vpCol2: vec4<f32>,
  vpCol3: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: OctreeUnpackUniforms;
@group(0) @binding(1) var<storage, read> packedWords: array<u32>;
@group(0) @binding(2) var<storage, read> heightLut: array<vec4<f32>, 256>;
@group(0) @binding(3) var<storage, read_write> outCounter: array<atomic<u32>, 4>;
@group(0) @binding(4) var<storage, read_write> outPositions: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> outColors: array<f32>;

fn readU8(byteIndex: u32) -> u32 {
  let word = packedWords[byteIndex >> 2u];
  let shift = (byteIndex & 3u) * 8u;
  return (word >> shift) & 0xffu;
}

fn readU16Le(byteIndex: u32) -> u32 {
  return readU8(byteIndex) | (readU8(byteIndex + 1u) << 8u);
}

@compute @workgroup_size(256)
fn csUnpackAndCullOctreeNode(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let idx = (wid.y * params.workgroupCols + wid.x) * 256u + lid.x;
  if (idx >= params.pointCount) {
    return;
  }

  let xyzBase = params.byteOffsets.x + idx * 6u;
  let qx = f32(readU16Le(xyzBase));
  let qy = f32(readU16Le(xyzBase + 2u));
  let qz = f32(readU16Le(xyzBase + 4u));
  let inv65535 = 1.0 / 65535.0;
  let px = params.boundsMin.x + qx * inv65535 * params.boundsSpan.x;
  let py = params.boundsMin.y + qy * inv65535 * params.boundsSpan.y;
  let pz = params.boundsMin.z + qz * inv65535 * params.boundsSpan.z;

  if ((params.flags & 4u) != 0u) {
    let clip =
      params.vpCol0 * px +
      params.vpCol1 * py +
      params.vpCol2 * pz +
      params.vpCol3;
    if (
      clip.w <= 0.0 ||
      abs(clip.x) > clip.w * 1.05 ||
      abs(clip.y) > clip.w * 1.05 ||
      clip.z < -clip.w * 1.05 ||
      clip.z > clip.w * 1.05
    ) {
      return;
    }
  }

  let slot = atomicAdd(&outCounter[0], 1u);
  if (slot >= params.maxOutPoints) {
    return;
  }

  outPositions[slot] = vec4<f32>(px, py, pz, 1.0);
  let outBase = slot * 3u;

  let hasRgb = (params.flags & 2u) != 0u;
  let preferRgb = (params.flags & 16u) != 0u;
  if (hasRgb && preferRgb) {
    let rgbBase = params.byteOffsets.z + idx * 3u;
    let inv255 = 1.0 / 255.0;
    outColors[outBase] = f32(readU8(rgbBase)) * inv255;
    outColors[outBase + 1u] = f32(readU8(rgbBase + 1u)) * inv255;
    outColors[outBase + 2u] = f32(readU8(rgbBase + 2u)) * inv255;
    return;
  }

  let normZ = select(
    0.5,
    clamp((pz - params.zRange.x) * params.zRange.y, 0.0, 1.0),
    params.zRange.y > 0.0,
  );
  let lutIdx = min(255u, u32(floor(normZ * 255.0 + 0.5)));
  let rgb = heightLut[lutIdx];
  outColors[outBase] = rgb.x;
  outColors[outBase + 1u] = rgb.y;
  outColors[outBase + 2u] = rgb.z;
}
`;

export const OCTREE_UNPACK_DIRECT_WGSL = `
struct OctreeDirectUnpackUniforms {
  boundsMin: vec3<f32>,
  pointCount: u32,
  boundsSpan: vec3<f32>,
  flags: u32,
  byteOffsets: vec4<u32>,
  zRange: vec2<f32>,
  maxOutPoints: u32,
  workgroupCols: u32,
};

@group(0) @binding(0) var<uniform> params: OctreeDirectUnpackUniforms;
@group(0) @binding(1) var<storage, read> packedWords: array<u32>;
@group(0) @binding(2) var<storage, read> heightLut: array<vec4<f32>, 256>;
@group(0) @binding(3) var<storage, read_write> outPositions: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> outColors: array<vec4<f32>>;

fn readU8(byteIndex: u32) -> u32 {
  let word = packedWords[byteIndex >> 2u];
  let shift = (byteIndex & 3u) * 8u;
  return (word >> shift) & 0xffu;
}

fn readU16Le(byteIndex: u32) -> u32 {
  return readU8(byteIndex) | (readU8(byteIndex + 1u) << 8u);
}

@compute @workgroup_size(256)
fn csUnpackOctreeNodeDirect(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let idx = (wid.y * params.workgroupCols + wid.x) * 256u + lid.x;
  if (idx >= params.pointCount) {
    return;
  }

  let slot = params.byteOffsets.w + idx;
  if (slot >= params.maxOutPoints) {
    return;
  }

  let xyzBase = params.byteOffsets.x + idx * 6u;
  let qx = f32(readU16Le(xyzBase));
  let qy = f32(readU16Le(xyzBase + 2u));
  let qz = f32(readU16Le(xyzBase + 4u));
  let inv65535 = 1.0 / 65535.0;
  let px = params.boundsMin.x + qx * inv65535 * params.boundsSpan.x;
  let py = params.boundsMin.y + qy * inv65535 * params.boundsSpan.y;
  let pz = params.boundsMin.z + qz * inv65535 * params.boundsSpan.z;

  outPositions[slot] = vec4<f32>(px, py, pz, 1.0);

  let hasRgb = (params.flags & 2u) != 0u;
  let preferRgb = (params.flags & 16u) != 0u;
  if (hasRgb && preferRgb) {
    let rgbBase = params.byteOffsets.z + idx * 3u;
    let inv255 = 1.0 / 255.0;
    outColors[slot] = vec4<f32>(
      f32(readU8(rgbBase)) * inv255,
      f32(readU8(rgbBase + 1u)) * inv255,
      f32(readU8(rgbBase + 2u)) * inv255,
      1.0,
    );
    return;
  }

  let normZ = select(
    0.5,
    clamp((pz - params.zRange.x) * params.zRange.y, 0.0, 1.0),
    params.zRange.y > 0.0,
  );
  let lutIdx = min(255u, u32(floor(normZ * 255.0 + 0.5)));
  let rgb = heightLut[lutIdx];
  outColors[slot] = vec4<f32>(rgb.x, rgb.y, rgb.z, 1.0);
}
`;

export interface GpuOctreeBatchUnpackRequest {
  readonly manifest: AapPointCloudLodManifestV1;
  readonly nodes: readonly {
    readonly node: AapPointCloudLodNodeV1;
    readonly packedBytes: Uint8Array;
  }[];
  readonly maxPoints: number;
  readonly frustumCullPoints?: boolean;
  readonly viewProjMatrix?: Float32Array | null;
  readonly preferNativeRgb?: boolean;
  readonly readbackKind?: "normal" | "diagnostic";
  readonly signal?: AbortSignal;
}

export interface GpuOctreeBatchUnpackResult {
  readonly backend: "webgpu" | "cpu";
  readonly pointCount: number;
  readonly positions: Float32Array;
  readonly positionsVec4?: Float32Array;
  readonly colors: Float32Array;
  readonly gpuElapsedMs: number;
}

export interface GpuOctreeDirectUnpackRequest {
  readonly manifest: AapPointCloudLodManifestV1;
  readonly nodes: readonly {
    readonly node: AapPointCloudLodNodeV1;
    readonly packedBytes: Uint8Array;
  }[];
  readonly maxPoints: number;
  readonly targetPositionBuffer: GPUBuffer;
  readonly targetColorBuffer: GPUBuffer;
  readonly targetCapacityPoints: number;
  readonly preferNativeRgb?: boolean;
  readonly signal?: AbortSignal;
}

export interface GpuOctreeDirectUnpackResult {
  readonly backend: "webgpu";
  readonly pointCount: number;
  readonly gpuElapsedMs: number;
  readonly readbackCount: 0;
}

export interface OctreePipelineReadbackCounters {
  readonly directGpuUnpackCount: number;
  readonly normalRefinementReadbackCount: number;
  readonly diagnosticReadbackCount: number;
}

export class GpuOctreeCullUnpackPipeline {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly session: WorkbenchGpuReadySession;
  private readonly bgl: GPUBindGroupLayout;
  private readonly pipeline: GPUComputePipeline;
  private readonly directBgl: GPUBindGroupLayout;
  private readonly directPipeline: GPUComputePipeline;
  private readonly heightLutBuf: GPUBuffer;
  private readonly counterBuf: GPUBuffer;
  private readonly counterReadbackBuf: GPUBuffer;
  private outPosBuf: GPUBuffer | null = null;
  private outColBuf: GPUBuffer | null = null;
  private outReadbackPosBuf: GPUBuffer | null = null;
  private outReadbackColBuf: GPUBuffer | null = null;
  private outCapacityPoints = 0;
  private allocatedBytes = 0;
  private directGpuUnpackCount = 0;
  private normalRefinementReadbackCount = 0;
  private diagnosticReadbackCount = 0;
  private unpackChain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private invalidated = false;

  constructor(runtime: WorkbenchGpuRuntime, session: WorkbenchGpuReadySession) {
    this.runtime = runtime;
    this.session = session;
    const { device } = session;

    this.bgl = device.createBindGroupLayout({
      label: "octree-unpack-cull-bgl",
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 2,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 3,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 4,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 5,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "storage" },
        },
      ],
    });

    const shaderModule = device.createShaderModule({
      label: "octree-unpack-cull-wgsl",
      code: OCTREE_UNPACK_CULL_WGSL,
    });

    this.pipeline = device.createComputePipeline({
      label: "octree-unpack-cull-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.bgl] }),
      compute: {
        module: shaderModule,
        entryPoint: "csUnpackAndCullOctreeNode",
      },
    });

    this.directBgl = device.createBindGroupLayout({
      label: "octree-unpack-direct-bgl",
      entries: [
        {
          binding: 0,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 2,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 3,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "storage" },
        },
        {
          binding: 4,
          visibility: GPU_SHADER_STAGE.COMPUTE,
          buffer: { type: "storage" },
        },
      ],
    });

    const directShaderModule = device.createShaderModule({
      label: "octree-unpack-direct-wgsl",
      code: OCTREE_UNPACK_DIRECT_WGSL,
    });

    this.directPipeline = device.createComputePipeline({
      label: "octree-unpack-direct-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.directBgl] }),
      compute: {
        module: directShaderModule,
        entryPoint: "csUnpackOctreeNodeDirect",
      },
    });

    this.heightLutBuf = device.createBuffer({
      label: "octree-height-lut",
      size: OCTREE_HEIGHT_LUT_VEC4.byteLength,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
    });
    device.queue.writeBuffer(
      this.heightLutBuf,
      0,
      OCTREE_HEIGHT_LUT_VEC4.buffer,
      OCTREE_HEIGHT_LUT_VEC4.byteOffset,
      OCTREE_HEIGHT_LUT_VEC4.byteLength,
    );

    this.counterBuf = device.createBuffer({
      label: "octree-unpack-counter",
      size: 16,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.counterReadbackBuf = device.createBuffer({
      label: "octree-unpack-counter-readback",
      size: 16,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.allocatedBytes = OCTREE_HEIGHT_LUT_VEC4.byteLength + 32;
  }

  getAllocatedBytes(): number {
    return this.disposed || this.invalidated ? 0 : this.allocatedBytes;
  }

  getReadbackCounters(): OctreePipelineReadbackCounters {
    return {
      directGpuUnpackCount: this.directGpuUnpackCount,
      normalRefinementReadbackCount: this.normalRefinementReadbackCount,
      diagnosticReadbackCount: this.diagnosticReadbackCount,
    };
  }

  unpackBatchDirectToGpu(
    request: GpuOctreeDirectUnpackRequest,
  ): GpuOctreeDirectUnpackResult | null {
    request.signal?.throwIfAborted();
    const t0 = performance.now();
    if (!this.isDeviceUsable()) {
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }
    if (request.nodes.length === 0 || request.maxPoints <= 0 || request.targetCapacityPoints <= 0) {
      return {
        backend: "webgpu",
        pointCount: 0,
        gpuElapsedMs: 0,
        readbackCount: 0,
      };
    }

    const totalCandidatePoints = request.nodes.reduce(
      (acc, entry) => acc + entry.node.point_count,
      0,
    );
    const capPoints = Math.min(
      request.maxPoints,
      request.targetCapacityPoints,
      Math.max(0, totalCandidatePoints),
    );
    if (capPoints <= 0) {
      return {
        backend: "webgpu",
        pointCount: 0,
        gpuElapsedMs: 0,
        readbackCount: 0,
      };
    }

    const { device } = this.session;
    const packedLimit = Math.min(
      device.limits.maxStorageBufferBindingSize,
      device.limits.maxBufferSize,
    );
    if (
      request.nodes.some(
        ({ packedBytes }) => Math.max(16, align4(packedBytes.byteLength)) > packedLimit,
      )
    ) {
      return null;
    }

    const hasIntensity = request.manifest.attributes.includes("intensity");
    const hasRgb = request.manifest.attributes.includes("rgb");
    const zMin = request.manifest.bounds.min[2];
    const zSpan = request.manifest.bounds.max[2] - zMin;
    const invZSpan = zSpan > 1e-6 ? 1 / zSpan : 0;
    const flags =
      (hasIntensity ? 1 : 0) | (hasRgb ? 2 : 0) | (request.preferNativeRgb && hasRgb ? 16 : 0);

    const enc = device.createCommandEncoder({ label: "octree-unpack-direct-encoder" });
    const tempBuffers: GPUBuffer[] = [];
    let outputOffsetPoints = 0;

    for (const entry of request.nodes) {
      if (outputOffsetPoints >= capPoints) break;
      const { node, packedBytes } = entry;
      const takePoints = Math.min(node.point_count, capPoints - outputOffsetPoints);
      if (takePoints <= 0 || packedBytes.byteLength === 0) continue;

      const layout = computePackedOctreeNodeByteLayout(node.point_count, hasIntensity, hasRgb);
      const alignedSize = Math.max(16, align4(packedBytes.byteLength));
      const packedBuf = device.createBuffer({
        size: alignedSize,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      if ((packedBytes.byteLength & 3) === 0) {
        device.queue.writeBuffer(
          packedBuf,
          0,
          packedBytes.buffer,
          packedBytes.byteOffset,
          packedBytes.byteLength,
        );
      } else {
        const padded = new Uint8Array(alignedSize);
        padded.set(packedBytes);
        device.queue.writeBuffer(packedBuf, 0, padded);
      }
      tempBuffers.push(packedBuf);

      const totalWg = Math.max(1, Math.ceil(takePoints / 256));
      const wgCols = Math.min(32768, totalWg);
      const wgRows = Math.ceil(totalWg / wgCols);

      const rawUniformBytes = new ArrayBuffer(64);
      const uf32 = new Float32Array(rawUniformBytes);
      const uu32 = new Uint32Array(rawUniformBytes);
      uf32[0] = node.bounds[0];
      uf32[1] = node.bounds[1];
      uf32[2] = node.bounds[2];
      uu32[3] = takePoints;
      uf32[4] = node.bounds[3] - node.bounds[0];
      uf32[5] = node.bounds[4] - node.bounds[1];
      uf32[6] = node.bounds[5] - node.bounds[2];
      uu32[7] = flags;
      uu32[8] = layout.xyzByteOffset;
      uu32[9] = layout.intensityByteOffset;
      uu32[10] = layout.rgbByteOffset;
      uu32[11] = outputOffsetPoints;
      uf32[12] = zMin;
      uf32[13] = invZSpan;
      uu32[14] = capPoints;
      uu32[15] = wgCols;

      const rawUniformBuf = device.createBuffer({
        size: 64,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      device.queue.writeBuffer(rawUniformBuf, 0, rawUniformBytes);
      tempBuffers.push(rawUniformBuf);

      const bg = device.createBindGroup({
        layout: this.directBgl,
        entries: [
          { binding: 0, resource: { buffer: rawUniformBuf } },
          { binding: 1, resource: { buffer: packedBuf } },
          { binding: 2, resource: { buffer: this.heightLutBuf } },
          { binding: 3, resource: { buffer: request.targetPositionBuffer } },
          { binding: 4, resource: { buffer: request.targetColorBuffer } },
        ],
      });

      const pass = enc.beginComputePass();
      pass.setPipeline(this.directPipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(wgCols, wgRows, 1);
      pass.end();
      outputOffsetPoints += takePoints;
    }

    if (request.signal?.aborted || !this.isDeviceUsable()) {
      for (const buf of tempBuffers) buf.destroy();
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }

    device.queue.submit([enc.finish()]);
    for (const buf of tempBuffers) buf.destroy();
    this.directGpuUnpackCount += 1;

    return {
      backend: "webgpu",
      pointCount: outputOffsetPoints,
      gpuElapsedMs: performance.now() - t0,
      readbackCount: 0,
    };
  }

  private isDeviceUsable(): boolean {
    if (this.disposed || this.invalidated) return false;
    if (this.runtime.getCircuitState().kind !== "open") return false;
    const activeGen = this.runtime.getActiveGeneration();
    if (activeGen !== null && activeGen !== this.session.generation) return false;
    return true;
  }

  invalidate(): void {
    this.invalidated = true;
    this.dispose();
  }

  private ensureOutputCapacity(maxPoints: number): boolean {
    const { device } = this.session;
    const needed = Math.max(1024, Math.ceil(maxPoints / 4096) * 4096);
    const posBytes = needed * SHARED_POINT_POSITION_BYTES_PER_POINT;
    const colBytes = needed * 12;
    const maxStorage = device.limits?.maxStorageBufferBindingSize ?? 134_217_728;
    const maxBuffer = device.limits?.maxBufferSize ?? 268_435_456;
    if (posBytes > maxStorage || posBytes > maxBuffer) {
      return false;
    }
    if (this.outCapacityPoints >= needed && this.outPosBuf && this.outColBuf) {
      return true;
    }
    this.outPosBuf?.destroy();
    this.outColBuf?.destroy();
    this.outReadbackPosBuf?.destroy();
    this.outReadbackColBuf?.destroy();

    this.outPosBuf = device.createBuffer({
      label: "octree-out-positions-vec4",
      size: posBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.outColBuf = device.createBuffer({
      label: "octree-out-colors",
      size: colBytes,
      usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_SRC,
    });
    this.outReadbackPosBuf = device.createBuffer({
      label: "octree-readback-positions-vec4",
      size: posBytes,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.outReadbackColBuf = device.createBuffer({
      label: "octree-readback-colors",
      size: colBytes,
      usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
    });
    this.outCapacityPoints = needed;
    this.allocatedBytes = OCTREE_HEIGHT_LUT_VEC4.byteLength + 32 + posBytes * 2 + colBytes * 2;
    return true;
  }

  async unpackBatch(request: GpuOctreeBatchUnpackRequest): Promise<GpuOctreeBatchUnpackResult> {
    if (!this.isDeviceUsable()) {
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }
    const next = this.unpackChain.then(
      () => this.unpackBatchSerial(request),
      () => this.unpackBatchSerial(request),
    );
    this.unpackChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async unpackBatchSerial(
    request: GpuOctreeBatchUnpackRequest,
  ): Promise<GpuOctreeBatchUnpackResult> {
    request.signal?.throwIfAborted();
    const t0 = performance.now();
    if (!this.isDeviceUsable()) {
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }
    if (request.nodes.length === 0 || request.maxPoints <= 0) {
      return {
        backend: "webgpu",
        pointCount: 0,
        positions: new Float32Array(0),
        colors: new Float32Array(0),
        gpuElapsedMs: 0,
      };
    }

    const totalCandidatePoints = request.nodes.reduce(
      (acc, entry) => acc + entry.node.point_count,
      0,
    );
    const capPoints = Math.min(request.maxPoints, Math.max(1, totalCandidatePoints));
    const { device } = this.session;
    const packedLimit = Math.min(
      device.limits.maxStorageBufferBindingSize,
      device.limits.maxBufferSize,
    );
    if (
      request.nodes.some(
        ({ packedBytes }) => Math.max(16, align4(packedBytes.byteLength)) > packedLimit,
      ) ||
      !this.ensureOutputCapacity(capPoints)
    ) {
      return unpackSelectedOctreeNodesCpu(request);
    }

    const zeroCounter = new Uint32Array([0, 0, 0, 0]);
    device.queue.writeBuffer(this.counterBuf, 0, zeroCounter);

    const hasIntensity = request.manifest.attributes.includes("intensity");
    const hasRgb = request.manifest.attributes.includes("rgb");
    const zMin = request.manifest.bounds.min[2];
    const zSpan = request.manifest.bounds.max[2] - zMin;
    const invZSpan = zSpan > 1e-6 ? 1 / zSpan : 0;
    const vp = request.viewProjMatrix;
    const cullFlag = request.frustumCullPoints && vp && vp.length === 16 ? 4 : 0;
    const flags =
      (hasIntensity ? 1 : 0) |
      (hasRgb ? 2 : 0) |
      cullFlag |
      (request.preferNativeRgb && hasRgb ? 16 : 0);

    const enc = device.createCommandEncoder({ label: "octree-unpack-cull-encoder" });
    const tempBuffers: GPUBuffer[] = [];

    for (const entry of request.nodes) {
      const { node, packedBytes } = entry;
      if (node.point_count <= 0 || packedBytes.byteLength === 0) continue;
      const layout = computePackedOctreeNodeByteLayout(node.point_count, hasIntensity, hasRgb);
      const alignedSize = Math.max(16, align4(packedBytes.byteLength));
      const packedBuf = device.createBuffer({
        size: alignedSize,
        usage: GPU_BUFFER_USAGE.STORAGE | GPU_BUFFER_USAGE.COPY_DST,
      });
      if ((packedBytes.byteLength & 3) === 0) {
        device.queue.writeBuffer(
          packedBuf,
          0,
          packedBytes.buffer,
          packedBytes.byteOffset,
          packedBytes.byteLength,
        );
      } else {
        const padded = new Uint8Array(alignedSize);
        padded.set(packedBytes);
        device.queue.writeBuffer(packedBuf, 0, padded);
      }
      tempBuffers.push(packedBuf);

      const totalWg = Math.max(1, Math.ceil(node.point_count / 256));
      const wgCols = Math.min(32768, totalWg);
      const wgRows = Math.ceil(totalWg / wgCols);

      const rawUniformBytes = new ArrayBuffer(128);
      const uf32 = new Float32Array(rawUniformBytes);
      const uu32 = new Uint32Array(rawUniformBytes);
      uf32[0] = node.bounds[0];
      uf32[1] = node.bounds[1];
      uf32[2] = node.bounds[2];
      uu32[3] = node.point_count;
      uf32[4] = node.bounds[3] - node.bounds[0];
      uf32[5] = node.bounds[4] - node.bounds[1];
      uf32[6] = node.bounds[5] - node.bounds[2];
      uu32[7] = flags;
      uu32[8] = layout.xyzByteOffset;
      uu32[9] = layout.intensityByteOffset;
      uu32[10] = layout.rgbByteOffset;
      uu32[11] = 0;
      uf32[12] = zMin;
      uf32[13] = invZSpan;
      uu32[14] = capPoints;
      uu32[15] = wgCols;
      if (vp && vp.length === 16) {
        uf32.set(vp, 16);
      } else {
        uf32[16] = 1;
        uf32[21] = 1;
        uf32[26] = 1;
        uf32[31] = 1;
      }

      const rawUniformBuf = device.createBuffer({
        size: 128,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      device.queue.writeBuffer(rawUniformBuf, 0, rawUniformBytes);
      tempBuffers.push(rawUniformBuf);

      const bg = device.createBindGroup({
        layout: this.bgl,
        entries: [
          { binding: 0, resource: { buffer: rawUniformBuf } },
          { binding: 1, resource: { buffer: packedBuf } },
          { binding: 2, resource: { buffer: this.heightLutBuf } },
          { binding: 3, resource: { buffer: this.counterBuf } },
          { binding: 4, resource: { buffer: this.outPosBuf! } },
          { binding: 5, resource: { buffer: this.outColBuf! } },
        ],
      });

      const pass = enc.beginComputePass();
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(wgCols, wgRows, 1);
      pass.end();
    }

    const copyPosBytes = capPoints * SHARED_POINT_POSITION_BYTES_PER_POINT;
    const copyColBytes = capPoints * 12;
    if (request.signal?.aborted || !this.isDeviceUsable()) {
      for (const buf of tempBuffers) buf.destroy();
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }
    enc.copyBufferToBuffer(this.counterBuf, 0, this.counterReadbackBuf, 0, 16);
    enc.copyBufferToBuffer(this.outPosBuf!, 0, this.outReadbackPosBuf!, 0, copyPosBytes);
    enc.copyBufferToBuffer(this.outColBuf!, 0, this.outReadbackColBuf!, 0, copyColBytes);
    device.queue.submit([enc.finish()]);
    for (const buf of tempBuffers) buf.destroy();

    if (request.signal?.aborted || !this.isDeviceUsable()) {
      throw new DOMException("Octree compute device invalidated", "AbortError");
    }

    const readPos = this.outReadbackPosBuf!;
    const readCol = this.outReadbackColBuf!;
    if (request.readbackKind === "normal") {
      this.normalRefinementReadbackCount += 1;
    } else {
      this.diagnosticReadbackCount += 1;
    }
    try {
      await Promise.all([
        this.counterReadbackBuf.mapAsync(GPU_MAP_MODE.READ, 0, 16),
        readPos.mapAsync(GPU_MAP_MODE.READ, 0, copyPosBytes),
        readCol.mapAsync(GPU_MAP_MODE.READ, 0, copyColBytes),
      ]);
      request.signal?.throwIfAborted();
      if (!this.isDeviceUsable()) {
        throw new DOMException("Octree compute device invalidated", "AbortError");
      }
      const count = new Uint32Array(this.counterReadbackBuf.getMappedRange(0, 16))[0];
      const pointCount = Math.min(capPoints, count);
      const posByteLength = pointCount * SHARED_POINT_POSITION_BYTES_PER_POINT;
      const colByteLength = pointCount * 12;
      const positionsVec4 = pointCount
        ? new Float32Array(readPos.getMappedRange(0, posByteLength)).slice()
        : new Float32Array(0);
      return {
        backend: "webgpu",
        pointCount,
        positions: pointCount
          ? unpackVec4PositionsToXyz(positionsVec4, pointCount)
          : new Float32Array(0),
        positionsVec4,
        colors: pointCount
          ? new Float32Array(readCol.getMappedRange(0, colByteLength)).slice()
          : new Float32Array(0),
        gpuElapsedMs: performance.now() - t0,
      };
    } finally {
      if (!this.invalidated) {
        if (this.counterReadbackBuf.mapState !== "unmapped") this.counterReadbackBuf.unmap();
        if (readPos.mapState !== "unmapped") readPos.unmap();
        if (readCol.mapState !== "unmapped") readCol.unmap();
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.heightLutBuf.destroy();
    this.counterBuf.destroy();
    this.counterReadbackBuf.destroy();
    this.outPosBuf?.destroy();
    this.outColBuf?.destroy();
    this.outReadbackPosBuf?.destroy();
    this.outReadbackColBuf?.destroy();
    this.outPosBuf = null;
    this.outColBuf = null;
    this.outReadbackPosBuf = null;
    this.outReadbackColBuf = null;
    this.outCapacityPoints = 0;
    this.allocatedBytes = 0;
  }
}

export function unpackSelectedOctreeNodesCpu(
  request: GpuOctreeBatchUnpackRequest,
): GpuOctreeBatchUnpackResult {
  request.signal?.throwIfAborted();
  const t0 = performance.now();
  const totalCandidate = request.nodes.reduce((acc, e) => acc + e.node.point_count, 0);
  const capPoints = Math.min(request.maxPoints, Math.max(0, totalCandidate));
  if (capPoints <= 0) {
    return {
      backend: "cpu",
      pointCount: 0,
      positions: new Float32Array(0),
      colors: new Float32Array(0),
      gpuElapsedMs: 0,
    };
  }

  const positions = new Float32Array(capPoints * 3);
  const colors = new Float32Array(capPoints * 3);
  const vp = request.frustumCullPoints ? request.viewProjMatrix : null;
  let cursor = 0;

  for (const entry of request.nodes) {
    if (cursor >= capPoints) break;
    const decoded = decodePackedOctreeNodeV1(
      entry.packedBytes,
      entry.node,
      request.manifest.attributes,
      {
        zMin: request.manifest.bounds.min[2],
        zMax: request.manifest.bounds.max[2],
      },
    );
    const srcColors =
      request.preferNativeRgb && decoded.nativeRgb ? decoded.nativeRgb : decoded.heightColors;

    if (!vp || vp.length !== 16) {
      const take = Math.min(decoded.pointCount, capPoints - cursor);
      positions.set(decoded.positions.subarray(0, take * 3), cursor * 3);
      colors.set(srcColors.subarray(0, take * 3), cursor * 3);
      cursor += take;
      continue;
    }

    for (let i = 0; i < decoded.pointCount && cursor < capPoints; i += 1) {
      const i3 = i * 3;
      const px = decoded.positions[i3];
      const py = decoded.positions[i3 + 1];
      const pz = decoded.positions[i3 + 2];
      const cw = vp[3] * px + vp[7] * py + vp[11] * pz + vp[15];
      if (cw <= 0) continue;
      const cx = vp[0] * px + vp[4] * py + vp[8] * pz + vp[12];
      const cy = vp[1] * px + vp[5] * py + vp[9] * pz + vp[13];
      const cz = vp[2] * px + vp[6] * py + vp[10] * pz + vp[14];
      if (
        Math.abs(cx) > cw * 1.05 ||
        Math.abs(cy) > cw * 1.05 ||
        cz < -cw * 1.05 ||
        cz > cw * 1.05
      ) {
        continue;
      }
      const dst3 = cursor * 3;
      positions[dst3] = px;
      positions[dst3 + 1] = py;
      positions[dst3 + 2] = pz;
      colors[dst3] = srcColors[i3];
      colors[dst3 + 1] = srcColors[i3 + 1];
      colors[dst3 + 2] = srcColors[i3 + 2];
      cursor += 1;
    }
  }

  return {
    backend: "cpu",
    pointCount: cursor,
    positions: cursor === capPoints ? positions : positions.subarray(0, cursor * 3),
    colors: cursor === capPoints ? colors : colors.subarray(0, cursor * 3),
    gpuElapsedMs: performance.now() - t0,
  };
}
