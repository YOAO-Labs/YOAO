import * as d from "typegpu/data";
import type { Annotation, Keypoint, KeypointSchema, RotatedBboxGeometry } from "@/types";
import type { ClassesConfig } from "@/api/projects";
import type { AiBox } from "../state/transforms";
import { predictionSourceLabel } from "../state/transforms";
import {
  buildLabelText,
  fillAlpha,
  shouldShowLabel,
  strokeWidthFor,
  type AnnotationVisualConfig,
} from "../stage/annotationVisual";
import { displayClassName } from "../stage/colors";
import { keypointColorByIndex, SIBLING_HIGHLIGHT_COLOR } from "../stage/ImageStageShapes";
import type { PolygonRing } from "../stage/shared/geometry/evenOddFill";
import type {
  VideoEntryView,
  VideoGhostView,
  VideoTrackPreviewView,
} from "../stage/videoFrameViews";
import {
  resolveObjectColorForCanvas,
  type ObjectColorModeState,
} from "../state/objectColorModeStore";

export const VectorViewportUniformsSchema = d.struct({
  canvasSize: d.vec2f,
  pan: d.vec2f,
  scale: d.f32,
  dpr: d.f32,
  imageSize: d.vec2f,
  pickOriginPx: d.vec2f,
  isPickPass: d.u32,
  maxDrawRank: d.u32,
});

export type VectorViewportUniformsInput = d.InferInput<typeof VectorViewportUniformsSchema>;

export const GpuObbInstanceSchema = d.struct({
  centerNorm: d.vec2f,
  sizeNorm: d.vec2f,
  angleRad: d.f32,
  strokeWidthPx: d.f32,
  fillRgba: d.u32,
  strokeRgba: d.u32,
  dashOnPx: d.f32,
  dashOffPx: d.f32,
  pickId: d.u32,
  drawRank: d.u32,
});

export const GpuTriangleVertexSchema = d.struct({
  posNorm: d.vec2f,
  fillRgba: d.u32,
  pickId: d.u32,
  drawRank: d.u32,
  _pad0: d.u32,
  _pad1: d.vec2f,
});

export const GpuSegmentInstanceSchema = d.struct({
  p0Norm: d.vec2f,
  p1Norm: d.vec2f,
  strokeRgba: d.u32,
  strokeWidthPx: d.f32,
  dashOnPx: d.f32,
  dashOffPx: d.f32,
  hitHalfWidthPx: d.f32,
  pickId: d.u32,
  drawRank: d.u32,
  _pad0: d.u32,
});

export const GpuCircleInstanceSchema = d.struct({
  centerNorm: d.vec2f,
  radiusPx: d.f32,
  strokeWidthPx: d.f32,
  fillRgba: d.u32,
  strokeRgba: d.u32,
  hitRadiusPx: d.f32,
  pickId: d.u32,
  drawRank: d.u32,
  _pad0: d.u32,
  _pad1: d.vec2f,
});

export const OBB_STRIDE_FLOATS = 12;
export const TRI_VERTEX_STRIDE_FLOATS = 8;
export const SEG_STRIDE_FLOATS = 12;
export const CIRCLE_STRIDE_FLOATS = 12;

const COLOR_PARSE_CACHE = new Map<string, readonly [number, number, number]>();

export function parseCssColorToRgbBytes(raw: string): readonly [number, number, number] {
  const key = raw.trim().toLowerCase();
  const cached = COLOR_PARSE_CACHE.get(key);
  if (cached) return cached;

  let rgb: readonly [number, number, number] = [59, 130, 246];
  if (key.startsWith("#")) {
    const hex = key.slice(1);
    if (hex.length === 3) {
      rgb = [
        parseInt(hex[0] + hex[0], 16) || 0,
        parseInt(hex[1] + hex[1], 16) || 0,
        parseInt(hex[2] + hex[2], 16) || 0,
      ];
    } else if (hex.length >= 6) {
      rgb = [
        parseInt(hex.slice(0, 2), 16) || 0,
        parseInt(hex.slice(2, 4), 16) || 0,
        parseInt(hex.slice(4, 6), 16) || 0,
      ];
    }
  } else if (key.startsWith("rgb")) {
    const nums = key.match(/[\d.]+/g);
    if (nums && nums.length >= 3) {
      rgb = [
        Math.max(0, Math.min(255, Math.round(Number(nums[0])))),
        Math.max(0, Math.min(255, Math.round(Number(nums[1])))),
        Math.max(0, Math.min(255, Math.round(Number(nums[2])))),
      ];
    }
  } else if (key.startsWith("oklch")) {
    rgb = [220, 38, 38];
  } else if (key === "white") {
    rgb = [255, 255, 255];
  } else if (key === "black") {
    rgb = [0, 0, 0];
  }

  if (COLOR_PARSE_CACHE.size > 4096) COLOR_PARSE_CACHE.clear();
  COLOR_PARSE_CACHE.set(key, rgb);
  return rgb;
}

export function packPremultipliedRgbaU32(
  rgb: readonly [number, number, number],
  alpha01: number,
): number {
  const clampedA = Math.max(0, Math.min(1, alpha01));
  const aByte = Math.round(clampedA * 255);
  const rByte = Math.round(rgb[0] * clampedA);
  const gByte = Math.round(rgb[1] * clampedA);
  const bByte = Math.round(rgb[2] * clampedA);
  return (
    ((rByte & 0xff) | ((gByte & 0xff) << 8) | ((bByte & 0xff) << 16) | ((aByte & 0xff) << 24)) >>> 0
  );
}

export function packCssColorPremultipliedU32(cssColor: string, alpha01: number): number {
  return packPremultipliedRgbaU32(parseCssColorToRgbBytes(cssColor), alpha01);
}

type Pt2 = readonly [number, number];

const MAX_POLYGON_RINGS = 128;
const MAX_POLYGON_OUTLINE_VERTICES = 4096;
const MAX_POLYGON_EARCLIP_STEPS = 1_000_000;
const EMPTY_TRI_COORDS = new Float32Array(0);

interface PolygonLoops {
  readonly loops: readonly (readonly Pt2[])[];
  readonly vertexCount: number;
  readonly overBudget: boolean;
}

function inspectPolygonLoops(outerRings: readonly PolygonRing[]): PolygonLoops {
  const loops: (readonly Pt2[])[] = [];
  let vertexCount = 0;
  let ringCount = 0;
  for (const { points, holes } of outerRings) {
    if (++ringCount > MAX_POLYGON_RINGS) return { loops, vertexCount, overBudget: true };
    if (points.length >= 2) {
      loops.push(points);
      vertexCount += points.length;
    }
    if (holes) {
      for (const hole of holes) {
        if (++ringCount > MAX_POLYGON_RINGS) return { loops, vertexCount, overBudget: true };
        if (hole.length < 2) continue;
        loops.push(hole);
        vertexCount += hole.length;
      }
    }
  }
  return { loops, vertexCount, overBudget: vertexCount > MAX_POLYGON_OUTLINE_VERTICES };
}

function signedRingArea(pts: ReadonlyArray<Pt2>): number {
  let area2 = 0;
  const n = pts.length;
  for (let i = 0; i < n; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  return area2 * 0.5;
}

function cleanRingPoints(raw: ReadonlyArray<Pt2>): Pt2[] {
  const out: Pt2[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const p = raw[i];
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - p[0]) < 1e-9 && Math.abs(prev[1] - p[1]) < 1e-9) continue;
    out.push(p);
  }
  while (
    out.length > 1 &&
    Math.abs(out[0][0] - out[out.length - 1][0]) < 1e-9 &&
    Math.abs(out[0][1] - out[out.length - 1][1]) < 1e-9
  ) {
    out.pop();
  }
  return out;
}

function ensureWinding(pts: Pt2[], wantPositiveArea: boolean): Pt2[] {
  const area = signedRingArea(pts);
  if (area >= 0 === wantPositiveArea) return pts;
  return pts.slice().reverse();
}

export function pointInRingEvenOdd(px: number, py: number, ring: ReadonlyArray<Pt2>): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function pointInOuterRingsEvenOdd(
  px: number,
  py: number,
  outerRings: ReadonlyArray<PolygonRing>,
): boolean {
  let parity = false;
  for (const ring of outerRings) {
    if (ring.points.length >= 3 && pointInRingEvenOdd(px, py, ring.points)) {
      parity = !parity;
    }
    if (ring.holes) {
      for (const hole of ring.holes) {
        if (hole.length >= 3 && pointInRingEvenOdd(px, py, hole)) {
          parity = !parity;
        }
      }
    }
  }
  return parity;
}

function cross2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function pointInTriangleInclusive(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const c1 = cross2d(ax, ay, bx, by, px, py);
  const c2 = cross2d(bx, by, cx, cy, px, py);
  const c3 = cross2d(cx, cy, ax, ay, px, py);
  const hasNeg = c1 < -1e-11 || c2 < -1e-11 || c3 < -1e-11;
  const hasPos = c1 > 1e-11 || c2 > 1e-11 || c3 > 1e-11;
  return !(hasNeg && hasPos);
}

function bridgeHoleIntoOuter(outerCcw: Pt2[], holeCw: Pt2[]): Pt2[] {
  let holeMaxIdx = 0;
  for (let i = 1; i < holeCw.length; i += 1) {
    if (
      holeCw[i][0] > holeCw[holeMaxIdx][0] ||
      (holeCw[i][0] === holeCw[holeMaxIdx][0] && holeCw[i][1] < holeCw[holeMaxIdx][1])
    ) {
      holeMaxIdx = i;
    }
  }
  const hx = holeCw[holeMaxIdx][0];
  const hy = holeCw[holeMaxIdx][1];

  let bestIx = Infinity;
  let candidateOuterIdx = -1;
  const n = outerCcw.length;

  for (let i = 0; i < n; i += 1) {
    const a = outerCcw[i];
    const b = outerCcw[(i + 1) % n];
    if (a[1] > hy === b[1] > hy) {
      if (Math.abs(a[1] - hy) < 1e-11 && a[0] >= hx && a[0] < bestIx) {
        bestIx = a[0];
        candidateOuterIdx = i;
      }
      continue;
    }
    const ix = a[0] + ((hy - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
    if (ix >= hx - 1e-11 && ix < bestIx) {
      bestIx = ix;
      candidateOuterIdx = a[0] >= b[0] ? i : (i + 1) % n;
    }
  }

  if (candidateOuterIdx < 0) {
    let bestDist = Infinity;
    for (let i = 0; i < n; i += 1) {
      const d2 = (outerCcw[i][0] - hx) ** 2 + (outerCcw[i][1] - hy) ** 2;
      if (d2 < bestDist) {
        bestDist = d2;
        candidateOuterIdx = i;
      }
    }
  }

  const px = outerCcw[candidateOuterIdx][0];
  const py = outerCcw[candidateOuterIdx][1];
  let bestBridgeIdx = candidateOuterIdx;
  let bestAngle = Infinity;

  for (let i = 0; i < n; i += 1) {
    const v = outerCcw[i];
    if (v[0] < hx) continue;
    if (
      pointInTriangleInclusive(v[0], v[1], hx, hy, bestIx, hy, px, py) &&
      !(Math.abs(v[0] - px) < 1e-11 && Math.abs(v[1] - py) < 1e-11)
    ) {
      const prev = outerCcw[(i + n - 1) % n];
      const next = outerCcw[(i + 1) % n];
      if (cross2d(prev[0], prev[1], v[0], v[1], next[0], next[1]) <= 1e-11) {
        const ang = Math.abs(Math.atan2(v[1] - hy, v[0] - hx));
        if (ang < bestAngle) {
          bestAngle = ang;
          bestBridgeIdx = i;
        }
      }
    }
  }

  const merged: Pt2[] = [];
  for (let i = 0; i <= bestBridgeIdx; i += 1) {
    merged.push(outerCcw[i]);
  }
  for (let k = 0; k <= holeCw.length; k += 1) {
    merged.push(holeCw[(holeMaxIdx + k) % holeCw.length]);
  }
  for (let i = bestBridgeIdx; i < n; i += 1) {
    merged.push(outerCcw[i]);
  }
  return merged;
}

function earclipSimpleCcwPolygon(
  poly: Pt2[],
  outCoords: number[],
  budget: { remaining: number },
): boolean {
  const n = poly.length;
  if (n < 3) return true;
  if (n === 3) {
    outCoords.push(poly[0][0], poly[0][1], poly[1][0], poly[1][1], poly[2][0], poly[2][1]);
    return true;
  }

  const idx: number[] = new Array(n);
  for (let i = 0; i < n; i += 1) idx[i] = i;

  let cursor = 0;
  let strict = true;

  while (idx.length > 3) {
    let clipped = false;
    const m = idx.length;

    for (let step = 0; step < m; step += 1) {
      if (--budget.remaining < 0) return false;
      const curPos = (cursor + step) % m;
      const prevPos = (curPos + m - 1) % m;
      const nextPos = (curPos + 1) % m;
      const ia = idx[prevPos];
      const ib = idx[curPos];
      const ic = idx[nextPos];
      const a = poly[ia];
      const b = poly[ib];
      const c = poly[ic];

      const area2 = cross2d(a[0], a[1], b[0], b[1], c[0], c[1]);
      if (strict ? area2 <= 1e-12 : area2 < -1e-9) continue;

      let containsOther = false;
      if (strict) {
        for (let k = 0; k < m; k += 1) {
          if (--budget.remaining < 0) return false;
          if (k === prevPos || k === curPos || k === nextPos) continue;
          const p = poly[idx[k]];
          if (
            (Math.abs(p[0] - a[0]) < 1e-11 && Math.abs(p[1] - a[1]) < 1e-11) ||
            (Math.abs(p[0] - b[0]) < 1e-11 && Math.abs(p[1] - b[1]) < 1e-11) ||
            (Math.abs(p[0] - c[0]) < 1e-11 && Math.abs(p[1] - c[1]) < 1e-11)
          ) {
            continue;
          }
          if (pointInTriangleInclusive(p[0], p[1], a[0], a[1], b[0], b[1], c[0], c[1])) {
            containsOther = true;
            break;
          }
        }
      }
      if (containsOther) continue;

      if (Math.abs(area2) > 1e-13) {
        outCoords.push(a[0], a[1], b[0], b[1], c[0], c[1]);
      }
      idx.splice(curPos, 1);
      cursor = curPos % idx.length;
      clipped = true;
      strict = true;
      break;
    }

    if (!clipped) {
      if (strict) {
        strict = false;
      } else {
        const a = poly[idx[0]];
        const b = poly[idx[1]];
        const c = poly[idx[2]];
        if (Math.abs(cross2d(a[0], a[1], b[0], b[1], c[0], c[1])) > 1e-13) {
          outCoords.push(a[0], a[1], b[0], b[1], c[0], c[1]);
        }
        idx.splice(1, 1);
      }
    }
  }

  const a = poly[idx[0]];
  const b = poly[idx[1]];
  const c = poly[idx[2]];
  if (Math.abs(cross2d(a[0], a[1], b[0], b[1], c[0], c[1])) > 1e-13) {
    outCoords.push(a[0], a[1], b[0], b[1], c[0], c[1]);
  }
  return true;
}

export function triangulateEvenOddRings(outerRings: readonly PolygonRing[]): Float32Array {
  return triangulatePolygonLoops(inspectPolygonLoops(outerRings));
}

function triangulatePolygonLoops({ loops, overBudget }: PolygonLoops): Float32Array {
  if (overBudget) return EMPTY_TRI_COORDS;
  const rawLoops: Pt2[][] = [];
  for (const loop of loops) {
    const cleaned = cleanRingPoints(loop);
    if (cleaned.length >= 3) rawLoops.push(cleaned);
  }
  if (rawLoops.length === 0) return EMPTY_TRI_COORDS;

  const budget = { remaining: MAX_POLYGON_EARCLIP_STEPS };
  const coords: number[] = [];
  if (rawLoops.length === 1) {
    return earclipSimpleCcwPolygon(ensureWinding(rawLoops[0], true), coords, budget)
      ? new Float32Array(coords)
      : EMPTY_TRI_COORDS;
  }

  const areas = rawLoops.map((loop) => Math.abs(signedRingArea(loop)));
  const parents = new Int32Array(rawLoops.length).fill(-1);
  const depths = new Int32Array(rawLoops.length);

  for (let i = 0; i < rawLoops.length; i += 1) {
    const testPt = rawLoops[i][0];
    let bestParent = -1;
    let bestParentArea = Infinity;
    let depth = 0;
    for (let j = 0; j < rawLoops.length; j += 1) {
      if (i === j || areas[j] <= areas[i]) continue;
      if (pointInRingEvenOdd(testPt[0], testPt[1], rawLoops[j])) {
        depth += 1;
        if (areas[j] < bestParentArea) {
          bestParentArea = areas[j];
          bestParent = j;
        }
      }
    }
    parents[i] = bestParent;
    depths[i] = depth;
  }

  for (let i = 0; i < rawLoops.length; i += 1) {
    if ((depths[i] & 1) !== 0) continue;
    let exterior = ensureWinding(rawLoops[i], true);
    const directHoles: Pt2[][] = [];
    for (let j = 0; j < rawLoops.length; j += 1) {
      if (parents[j] === i && (depths[j] & 1) === 1) {
        directHoles.push(ensureWinding(rawLoops[j], false));
      }
    }
    directHoles.sort((a, b) => {
      let maxAx = -Infinity;
      let maxBx = -Infinity;
      for (const p of a) if (p[0] > maxAx) maxAx = p[0];
      for (const p of b) if (p[0] > maxBx) maxBx = p[0];
      return maxBx - maxAx;
    });
    for (const hole of directHoles) {
      exterior = bridgeHoleIntoOuter(exterior, hole);
    }
    if (!earclipSimpleCcwPolygon(exterior, coords, budget)) return EMPTY_TRI_COORDS;
  }

  return new Float32Array(coords);
}

export function pointInTriangulatedCoords(
  px: number,
  py: number,
  triCoords: Float32Array,
): boolean {
  for (let i = 0; i + 5 < triCoords.length; i += 6) {
    const ax = triCoords[i];
    const ay = triCoords[i + 1];
    const bx = triCoords[i + 2];
    const by = triCoords[i + 3];
    const cx = triCoords[i + 4];
    const cy = triCoords[i + 5];
    const c1 = cross2d(ax, ay, bx, by, px, py);
    const c2 = cross2d(bx, by, cx, cy, px, py);
    const c3 = cross2d(cx, cy, ax, ay, px, py);
    const hasNeg = c1 < 0 || c2 < 0 || c3 < 0;
    const hasPos = c1 > 0 || c2 > 0 || c3 > 0;
    if (!(hasNeg && hasPos)) return true;
  }
  return false;
}

export interface GpuDeclutteredLabelItem {
  readonly id: string;
  readonly text: string;
  readonly color: string;
  readonly anchorXNorm: number;
  readonly anchorYNorm: number;
  readonly opacity: number;
  readonly selected?: boolean;
}

export interface VectorScenePackInput {
  readonly imgW: number;
  readonly imgH: number;
  readonly visual: AnnotationVisualConfig;
  readonly fadedOpacity: number;
  readonly objectColorState: ObjectColorModeState;
  readonly colorConfig?: ClassesConfig;
  readonly keypointSchema?: KeypointSchema | null;
  readonly aiBoxes: readonly AiBox[];
  readonly fadedAiIds?: ReadonlySet<string>;
  readonly visibleSortedUserBoxes: readonly Annotation[];
  readonly selectedIds?: ReadonlySet<string>;
  readonly siblingHighlightChildBoxes?: readonly Annotation[];
  readonly excludedIds: ReadonlySet<string>;
  readonly startingDrawRank?: number;
  readonly startingPickId?: number;
}

export interface VideoVectorScenePackInput {
  readonly imgW: number;
  readonly imgH: number;
  readonly visual: AnnotationVisualConfig;
  readonly keypointSchema?: KeypointSchema | null;
  readonly entries: readonly VideoEntryView[];
  readonly previews: readonly VideoTrackPreviewView[];
  readonly ghost: VideoGhostView | null;
  readonly carryOverGhosts?: readonly VideoGhostView[];
  readonly occludedDotFillHex: string;
  readonly excludedIds: ReadonlySet<string>;
  readonly startingDrawRank?: number;
}

type Bounds = readonly [minX: number, minY: number, maxX: number, maxY: number];
type Obb = readonly [cx: number, cy: number, width: number, height: number, angle: number];

type ShapeGeometry =
  | { readonly kind: "obb"; readonly box: Obb }
  | { readonly kind: "polygon"; readonly rings: readonly PolygonRing[] }
  | { readonly kind: "polyline"; readonly points: readonly Pt2[] }
  | { readonly kind: "keypoint"; readonly points: readonly Keypoint[] };

type ShapeTemplate = { readonly anchor: Pt2 | null } & (
  | { readonly kind: "obb"; readonly box: Obb; readonly cos: number; readonly sin: number }
  | ({ readonly bounds: Bounds } & (
      | {
          readonly kind: "polygon";
          readonly triangles: Float32Array;
          readonly segments: Float32Array;
        }
      | { readonly kind: "polyline"; readonly segments: Float32Array }
      | { readonly kind: "keypoint"; readonly points: readonly Keypoint[] }
    ))
);

interface GeometryCacheEntry {
  readonly geometry: ShapeGeometry;
  readonly template: ShapeTemplate;
}

interface ShapePaint {
  readonly color: string;
  readonly opacity: number;
  readonly strokeWidth: number;
  readonly fillOpacity: number;
  readonly dashOn: number;
  readonly dashOff: number;
  readonly keypointRadius?: number;
  readonly keypointStrokeWidth?: number;
}

interface HitTestableEntry {
  readonly annotationId: string;
  readonly pickId: number;
  readonly drawRank: number;
  readonly template: ShapeTemplate;
  readonly paint: ShapePaint;
}

interface DirtyBufferRanges {
  readonly previous: ArrayBuffer;
  readonly ranges: readonly { readonly offset: number; readonly size: number }[];
}

type VectorBufferField = "obbData" | "triData" | "segData" | "circleData";

const VECTOR_BUFFER_STRIDES = {
  obbData: OBB_STRIDE_FLOATS,
  triData: TRI_VERTEX_STRIDE_FLOATS,
  segData: SEG_STRIDE_FLOATS,
  circleData: CIRCLE_STRIDE_FLOATS,
} as const;

export interface PackedVectorSceneBuffers {
  readonly obbData: ArrayBuffer;
  readonly obbCount: number;
  readonly triData: ArrayBuffer;
  readonly triVertexCount: number;
  readonly segData: ArrayBuffer;
  readonly segCount: number;
  readonly circleData: ArrayBuffer;
  readonly circleCount: number;
  readonly maxDrawRank: number;
  readonly shapeCount: number;
  readonly recompiledShapeCount: number;
  readonly reusedShapeCount: number;
  readonly pickIdToAnnotationId: readonly string[];
  readonly candidateLabels: readonly GpuDeclutteredLabelItem[];
  readonly revision: number;
  readonly dirtyRanges?: Readonly<Partial<Record<VectorBufferField, DirtyBufferRanges>>>;
}

function pointsEqual(a: readonly Pt2[], b: readonly Pt2[]): boolean {
  return (
    a === b || (a.length === b.length && a.every(([x, y], i) => x === b[i][0] && y === b[i][1]))
  );
}

function ringsEqual(a: readonly PolygonRing[], b: readonly PolygonRing[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((ring, i) => {
        const other = b[i];
        const holes = ring.holes;
        const otherHoles = other.holes;
        return (
          pointsEqual(ring.points, other.points) &&
          (holes === otherHoles ||
            ((holes?.length ?? 0) === (otherHoles?.length ?? 0) &&
              (!holes ||
                !otherHoles ||
                holes.every((points, j) => pointsEqual(points, otherHoles[j])))))
        );
      }))
  );
}

function geometryEqual(a: ShapeGeometry, b: ShapeGeometry): boolean {
  switch (a.kind) {
    case "obb":
      return b.kind === "obb" && a.box.every((value, i) => value === b.box[i]);
    case "polygon":
      return b.kind === "polygon" && ringsEqual(a.rings, b.rings);
    case "polyline":
      return b.kind === "polyline" && pointsEqual(a.points, b.points);
    case "keypoint":
      return (
        b.kind === "keypoint" &&
        (a.points === b.points ||
          (a.points.length === b.points.length &&
            a.points.every((point, i) => {
              const other = b.points[i];
              return point.x === other.x && point.y === other.y && point.v === other.v;
            })))
      );
  }
}

const EMPTY_BOUNDS: Bounds = [0, 0, 0, 0];

function buildPolygonOutline({ loops, vertexCount }: PolygonLoops): {
  segments: Float32Array;
  bounds: Bounds;
} {
  const segmentLimit = Math.min(vertexCount, MAX_POLYGON_OUTLINE_VERTICES);
  const ringSegments = new Float32Array(segmentLimit * 4);
  if (segmentLimit === 0) return { segments: ringSegments, bounds: EMPTY_BOUNDS };

  const reservedRingVertices =
    vertexCount > segmentLimit
      ? loops.reduce((total, pts) => total + Math.min(pts.length, 3), 0)
      : 0;
  const share = reservedRingVertices
    ? (segmentLimit - reservedRingVertices) / (vertexCount - reservedRingVertices)
    : 1;
  let cursor = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pts of loops) {
    const minimum = Math.min(pts.length, 3);
    const count = minimum + Math.floor((pts.length - minimum) * share);
    let a = pts[0];
    for (let i = 1; i <= count; i += 1) {
      const b = i < count ? pts[Math.floor((i * pts.length) / count)] : pts[0];
      ringSegments[cursor++] = a[0];
      ringSegments[cursor++] = a[1];
      ringSegments[cursor++] = b[0];
      ringSegments[cursor++] = b[1];
      if (a[0] < minX) minX = a[0];
      if (a[1] < minY) minY = a[1];
      if (a[0] > maxX) maxX = a[0];
      if (a[1] > maxY) maxY = a[1];
      a = b;
    }
  }
  return {
    segments: cursor === ringSegments.length ? ringSegments : ringSegments.subarray(0, cursor),
    bounds: [minX, minY, maxX, maxY],
  };
}

function buildOpenSegments(pts: ReadonlyArray<Pt2>): Float32Array {
  if (pts.length < 2) return new Float32Array(0);
  const segCoords = new Float32Array((pts.length - 1) * 4);
  for (let i = 0; i < pts.length - 1; i += 1) {
    const base = i * 4;
    segCoords[base] = pts[i][0];
    segCoords[base + 1] = pts[i][1];
    segCoords[base + 2] = pts[i + 1][0];
    segCoords[base + 3] = pts[i + 1][1];
  }
  return segCoords;
}

function boundsOfPoints<T>(
  pts: readonly T[],
  xOf: (point: T) => number,
  yOf: (point: T) => number,
): Bounds {
  if (pts.length === 0) return EMPTY_BOUNDS;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of pts) {
    const x = xOf(point);
    const y = yOf(point);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function distanceToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  if (len2 <= 1e-12) return wx * wx + wy * wy;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function boxGeometry({ x, y, w, h }: Pick<Annotation, "x" | "y" | "w" | "h">): ShapeGeometry {
  return { kind: "obb", box: [x + w * 0.5, y + h * 0.5, w, h, 0] };
}

function rotatedGeometry(
  g: RotatedBboxGeometry | NonNullable<VideoEntryView["rotatedBbox"]>,
): ShapeGeometry {
  return { kind: "obb", box: [g.cx, g.cy, g.w, g.h, (g.angle * Math.PI) / 180] };
}

function annotationGeometry(b: Annotation | AiBox): ShapeGeometry {
  if ("geometry" in b && b.geometry?.type === "rotated_bbox") return rotatedGeometry(b.geometry);
  if (b.polyline && b.polyline.length >= 2) return { kind: "polyline", points: b.polyline };
  if ("geometry" in b && b.geometry?.type === "keypoint") {
    return { kind: "keypoint", points: b.keypoints ?? b.geometry.points };
  }
  if (b.multiPolygon?.length) return { kind: "polygon", rings: b.multiPolygon };
  if (b.polygon && b.polygon.length >= 3) {
    return { kind: "polygon", rings: [{ points: b.polygon, holes: b.holes }] };
  }
  return boxGeometry(b);
}

function videoGeometry(entry: VideoEntryView): ShapeGeometry {
  if (entry.rotatedBbox) return rotatedGeometry(entry.rotatedBbox);
  if (entry.keypoints) return { kind: "keypoint", points: entry.keypoints };
  if (entry.points && entry.points.length >= (entry.open ? 2 : 3)) {
    return entry.open
      ? { kind: "polyline", points: entry.points }
      : { kind: "polygon", rings: [{ points: entry.points, holes: entry.holes }] };
  }
  return boxGeometry(entry.geom);
}

function compileTemplate(geometry: ShapeGeometry): ShapeTemplate {
  switch (geometry.kind) {
    case "obb": {
      const [cx, cy, width, height, angle] = geometry.box;
      return {
        ...geometry,
        anchor: [cx - width * 0.5, cy - height * 0.5],
        cos: Math.cos(angle),
        sin: Math.sin(angle),
      };
    }
    case "polygon": {
      const polygon = inspectPolygonLoops(geometry.rings);
      return {
        kind: "polygon",
        anchor: geometry.rings[0]?.points[0] ?? null,
        triangles: triangulatePolygonLoops(polygon),
        ...buildPolygonOutline(polygon),
      };
    }
    case "polyline":
      return {
        kind: "polyline",
        anchor: geometry.points[0],
        segments: buildOpenSegments(geometry.points),
        bounds: boundsOfPoints(
          geometry.points,
          (p) => p[0],
          (p) => p[1],
        ),
      };
    case "keypoint": {
      const anchor = geometry.points.find((p) => p.v > 0);
      return {
        ...geometry,
        anchor: anchor ? [anchor.x, anchor.y] : null,
        bounds: boundsOfPoints(
          geometry.points,
          (p) => p.x,
          (p) => p.y,
        ),
      };
    }
  }
}

const EMPTY_PRIMITIVE_BUFFER = new ArrayBuffer(0);
const EMPTY_KEYPOINT_EDGES: readonly (readonly [number, number])[] = [];

class PrimitiveBufferWriter {
  count = 0;
  private buffer: ArrayBuffer | undefined;
  private floats: Float32Array | undefined;
  private words: Uint32Array | undefined;
  private readonly ranges: { offset: number; size: number }[] = [];

  constructor(
    private readonly stride: number,
    private readonly previous: ArrayBuffer = EMPTY_PRIMITIVE_BUFFER,
  ) {}

  append(
    count: number,
    preservedAt: number | undefined,
    write: (floats: Float32Array, words: Uint32Array, begin: number) => void,
  ): number {
    const start = this.count;
    this.count += count;
    if (count === 0 || start === preservedAt) return start;

    const begin = start * this.stride;
    const end = this.count * this.stride;
    if (!this.words || !this.floats || end > this.words.length) {
      const old = this.words ?? new Uint32Array(this.previous);
      const capacity = Math.max(end, this.words ? old.length * 2 : old.length);
      this.buffer = new ArrayBuffer(capacity * 4);
      this.words = new Uint32Array(this.buffer);
      this.words.set(old);
      this.floats = new Float32Array(this.buffer);
    }
    if (preservedAt !== undefined) {
      this.words.set(
        new Uint32Array(this.previous, preservedAt * this.stride * 4, count * this.stride),
        begin,
      );
    } else {
      write(this.floats, this.words, begin);
    }

    const offset = begin * 4;
    const size = (end - begin) * 4;
    const last = this.ranges[this.ranges.length - 1];
    if (last && last.offset + last.size === offset) last.size += size;
    else this.ranges.push({ offset, size });
    return start;
  }

  finish(): { data: ArrayBuffer; dirty?: DirtyBufferRanges } {
    const size = this.count * this.stride * 4;
    const backing = this.buffer ?? this.previous;
    if (backing === this.previous && size === backing.byteLength) return { data: this.previous };
    return {
      data: size === backing.byteLength ? backing : backing.slice(0, size),
      dirty: this.previous.byteLength
        ? { previous: this.previous, ranges: this.ranges }
        : undefined,
    };
  }
}

function writeSegment(
  floats: Float32Array,
  words: Uint32Array,
  base: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stroke: number,
  width: number,
  dashOn: number,
  dashOff: number,
  hitWidth: number,
  pickId: number,
  rank: number,
): void {
  floats[base] = x0;
  floats[base + 1] = y0;
  floats[base + 2] = x1;
  floats[base + 3] = y1;
  words[base + 4] = stroke;
  floats[base + 5] = width;
  floats[base + 6] = dashOn;
  floats[base + 7] = dashOff;
  floats[base + 8] = hitWidth;
  words[base + 9] = pickId;
  words[base + 10] = rank;
}

function writeCircle(
  floats: Float32Array,
  words: Uint32Array,
  base: number,
  x: number,
  y: number,
  radius: number,
  strokeWidth: number,
  fill: number,
  stroke: number,
  hitRadius: number,
  pickId: number,
  rank: number,
): void {
  floats[base] = x;
  floats[base + 1] = y;
  floats[base + 2] = radius;
  floats[base + 3] = strokeWidth;
  words[base + 4] = fill;
  words[base + 5] = stroke;
  floats[base + 6] = hitRadius;
  words[base + 7] = pickId;
  words[base + 8] = rank;
}

interface ShapeSlot {
  readonly kind: "shape";
  readonly template: ShapeTemplate;
  readonly paint: ShapePaint;
  readonly pickId: number;
  readonly rank: number;
  readonly obb?: number;
  readonly tri?: number;
  readonly seg?: number;
  readonly circle?: number;
}

type DrawSlot =
  | ShapeSlot
  | {
      readonly kind: "preview";
      readonly preview: VideoTrackPreviewView;
      readonly occludedFill: string;
      readonly rank: number;
      readonly seg: number;
      readonly circle?: number;
    }
  | {
      readonly kind: "ghost";
      readonly points: readonly Pt2[];
      readonly open: boolean | undefined;
      readonly paint: ShapePaint;
      readonly rank: number;
      readonly seg: number;
    };

function paintEqual(a: ShapePaint, b: ShapePaint): boolean {
  return (
    a.color === b.color &&
    a.opacity === b.opacity &&
    a.strokeWidth === b.strokeWidth &&
    a.fillOpacity === b.fillOpacity &&
    a.dashOn === b.dashOn &&
    a.dashOff === b.dashOff &&
    a.keypointRadius === b.keypointRadius &&
    a.keypointStrokeWidth === b.keypointStrokeWidth
  );
}

const WHITE_RGB = [255, 255, 255] as const;

class VectorSceneWriter {
  readonly obbs: PrimitiveBufferWriter;
  readonly tris: PrimitiveBufferWriter;
  readonly segments: PrimitiveBufferWriter;
  readonly circles: PrimitiveBufferWriter;
  readonly hits: HitTestableEntry[] = [];
  readonly labels: GpuDeclutteredLabelItem[] = [];
  readonly slots = new Map<string, DrawSlot>();
  readonly pickIds: string[];
  readonly edges;
  private rank: number;

  constructor(
    private readonly previous: PackedVectorSceneBuffers | null,
    private readonly previousSlots: ReadonlyMap<string, DrawSlot>,
    private readonly schema: KeypointSchema | null | undefined,
    private readonly schemaUnchanged: boolean,
    startingRank: number,
    startingPickId: number,
  ) {
    this.obbs = new PrimitiveBufferWriter(VECTOR_BUFFER_STRIDES.obbData, previous?.obbData);
    this.tris = new PrimitiveBufferWriter(VECTOR_BUFFER_STRIDES.triData, previous?.triData);
    this.segments = new PrimitiveBufferWriter(VECTOR_BUFFER_STRIDES.segData, previous?.segData);
    this.circles = new PrimitiveBufferWriter(
      VECTOR_BUFFER_STRIDES.circleData,
      previous?.circleData,
    );
    this.pickIds = new Array<string>(startingPickId).fill("");
    this.rank = startingRank;
    this.edges = schema?.edges ?? EMPTY_KEYPOINT_EDGES;
  }

  appendShape(
    key: string,
    template: ShapeTemplate,
    paint: ShapePaint,
    annotationId?: string,
  ): void {
    const rank = ++this.rank;
    const pickId = annotationId === undefined ? 0 : this.pickIds.push(annotationId) - 1;
    if (annotationId !== undefined) {
      this.hits.push({ annotationId, pickId, drawRank: rank, template, paint });
    }

    const prev = this.previousSlots.get(key);
    const keep =
      prev?.kind === "shape" &&
      prev.rank === rank &&
      prev.pickId === pickId &&
      prev.template === template &&
      paintEqual(prev.paint, paint) &&
      (template.kind !== "keypoint" || this.schemaUnchanged)
        ? prev
        : undefined;
    const slot = { kind: "shape", template, paint, pickId, rank } as const;
    const { color, opacity, strokeWidth, fillOpacity, dashOn, dashOff } = paint;
    switch (template.kind) {
      case "obb": {
        const obb = this.obbs.append(1, keep?.obb, (floats, words, base) => {
          const rgb = parseCssColorToRgbBytes(color);
          floats.set(template.box, base);
          floats[base + 5] = strokeWidth;
          words[base + 6] = packPremultipliedRgbaU32(rgb, fillOpacity * opacity);
          words[base + 7] = packPremultipliedRgbaU32(rgb, opacity);
          floats[base + 8] = dashOn;
          floats[base + 9] = dashOff;
          words[base + 10] = pickId;
          words[base + 11] = rank;
        });
        this.slots.set(key, { ...slot, obb });
        break;
      }
      case "polygon":
      case "polyline": {
        const tri =
          template.kind === "polygon"
            ? this.tris.append(template.triangles.length / 2, keep?.tri, (floats, words, base) => {
                const fill = packCssColorPremultipliedU32(color, fillOpacity * opacity);
                const coords = template.triangles;
                for (let i = 0; i < coords.length; i += 2, base += TRI_VERTEX_STRIDE_FLOATS) {
                  floats[base] = coords[i];
                  floats[base + 1] = coords[i + 1];
                  words[base + 2] = fill;
                  words[base + 3] = pickId;
                  words[base + 4] = rank;
                }
              })
            : undefined;
        const coords = template.segments;
        const seg = this.segments.append(coords.length / 4, keep?.seg, (floats, words, base) => {
          const stroke = packCssColorPremultipliedU32(color, opacity);
          const hit = template.kind === "polyline" ? 5 : 2;
          for (let i = 0; i < coords.length; i += 4, base += SEG_STRIDE_FLOATS) {
            writeSegment(
              floats,
              words,
              base,
              coords[i],
              coords[i + 1],
              coords[i + 2],
              coords[i + 3],
              stroke,
              strokeWidth,
              dashOn,
              dashOff,
              hit,
              pickId,
              rank,
            );
          }
        });
        this.slots.set(key, { ...slot, tri, seg });
        break;
      }
      case "keypoint": {
        const points = template.points;
        let count = 0;
        for (const [from, to] of this.edges) {
          if (points[from]?.v && points[to]?.v) count++;
        }
        const seg = this.segments.append(count, keep?.seg, (floats, words, base) => {
          const rgb = parseCssColorToRgbBytes(color);
          for (const [from, to] of this.edges) {
            const a = points[from];
            const b = points[to];
            if (!a?.v || !b?.v) continue;
            const stroke = packPremultipliedRgbaU32(
              rgb,
              (a.v === 1 || b.v === 1 ? 0.6 : 1) * opacity,
            );
            writeSegment(
              floats,
              words,
              base,
              a.x,
              a.y,
              b.x,
              b.y,
              stroke,
              strokeWidth,
              0,
              0,
              5,
              pickId,
              rank,
            );
            base += SEG_STRIDE_FLOATS;
          }
        });
        const circle = this.circles.append(points.length, keep?.circle, (floats, words, base) => {
          for (let k = 0; k < points.length; k++, base += CIRCLE_STRIDE_FLOATS) {
            const p = points[k];
            const rgb = parseCssColorToRgbBytes(keypointColorByIndex(k, this.schema));
            const fill = packPremultipliedRgbaU32(
              p.v === 1 ? WHITE_RGB : rgb,
              p.v === 0 ? 0.25 * opacity : opacity,
            );
            const stroke = p.v === 0 ? 0 : packPremultipliedRgbaU32(rgb, opacity);
            writeCircle(
              floats,
              words,
              base,
              p.x,
              p.y,
              p.v === 0 ? 2.4 : (paint.keypointRadius ?? 4),
              p.v === 0 ? 0 : (paint.keypointStrokeWidth ?? strokeWidth),
              fill,
              stroke,
              p.v === 0 ? 0 : 8.5,
              p.v === 0 ? 0 : pickId,
              rank,
            );
          }
        });
        this.slots.set(key, { ...slot, seg, circle });
        break;
      }
    }
  }

  appendPreview(preview: VideoTrackPreviewView, occludedFill: string): void {
    const key = `preview:${preview.key}`;
    const { points, selected, color } = preview;
    const rank = ++this.rank;
    const prev = this.previousSlots.get(key);
    const keep =
      prev?.kind === "preview" &&
      prev.rank === rank &&
      prev.preview.points === points &&
      prev.preview.selected === selected &&
      prev.preview.color === color
        ? prev
        : undefined;
    const stroke = packCssColorPremultipliedU32(color, selected ? 0.82 : 0.42);
    const seg = this.segments.append(
      Math.max(0, points.length - 1),
      keep?.seg,
      (floats, words, base) => {
        const width = selected ? 2.5 : 1.5;
        const dash = selected ? 0 : 4;
        for (let i = 1; i < points.length; i++, base += SEG_STRIDE_FLOATS) {
          const a = points[i - 1];
          const b = points[i];
          writeSegment(
            floats,
            words,
            base,
            a.x,
            a.y,
            b.x,
            b.y,
            stroke,
            width,
            dash,
            dash,
            0,
            0,
            rank,
          );
        }
      },
    );
    const circle = selected
      ? this.circles.append(
          points.length,
          keep?.occludedFill === occludedFill ? keep.circle : undefined,
          (floats, words, base) => {
            const occluded = packCssColorPremultipliedU32(occludedFill, 0.82);
            for (const p of points) {
              writeCircle(
                floats,
                words,
                base,
                p.x,
                p.y,
                p.occluded ? 5.5 : 4.2,
                1.5,
                p.occluded ? occluded : stroke,
                stroke,
                0,
                0,
                rank,
              );
              base += CIRCLE_STRIDE_FLOATS;
            }
          },
        )
      : undefined;
    this.slots.set(key, { kind: "preview", preview, occludedFill, rank, seg, circle });
  }

  appendGhostOutline(
    points: readonly Pt2[],
    open: boolean | undefined,
    paint: ShapePaint,
    key: string,
  ): void {
    const rank = ++this.rank;
    const prev = this.previousSlots.get(key);
    const keep =
      prev?.kind === "ghost" &&
      prev.rank === rank &&
      prev.open === open &&
      pointsEqual(prev.points, points) &&
      paintEqual(prev.paint, paint)
        ? prev
        : undefined;
    const count = open ? points.length - 1 : Math.min(points.length, MAX_POLYGON_OUTLINE_VERTICES);
    const step = open ? 1 : points.length / count;
    const seg = this.segments.append(count, keep?.seg, (floats, words, base) => {
      const stroke = packCssColorPremultipliedU32(paint.color, paint.opacity);
      for (let i = 0; i < count; i++, base += SEG_STRIDE_FLOATS) {
        const a = points[Math.floor(i * step)];
        const b = points[i + 1 < count || open ? Math.floor((i + 1) * step) : 0];
        writeSegment(
          floats,
          words,
          base,
          a[0],
          a[1],
          b[0],
          b[1],
          stroke,
          paint.strokeWidth,
          paint.dashOn,
          paint.dashOff,
          0,
          0,
          rank,
        );
      }
    });
    this.slots.set(key, { kind: "ghost", points, open, paint, rank, seg });
  }

  finish(recompiled: number, dimensionsChanged: boolean): PackedVectorSceneBuffers {
    const obb = this.obbs.finish();
    const tri = this.tris.finish();
    const seg = this.segments.finish();
    const circle = this.circles.finish();
    const prev = this.previous;
    if (
      prev &&
      !dimensionsChanged &&
      obb.data === prev.obbData &&
      tri.data === prev.triData &&
      seg.data === prev.segData &&
      circle.data === prev.circleData &&
      this.rank === prev.maxDrawRank &&
      this.pickIds.length === prev.pickIdToAnnotationId.length &&
      this.pickIds.every((id, i) => id === prev.pickIdToAnnotationId[i]) &&
      this.labels.length === prev.candidateLabels.length &&
      this.labels.every((a, i) => {
        const b = prev.candidateLabels[i];
        return (
          a.id === b.id &&
          a.text === b.text &&
          a.color === b.color &&
          a.selected === b.selected &&
          a.anchorXNorm === b.anchorXNorm &&
          a.anchorYNorm === b.anchorYNorm &&
          a.opacity === b.opacity
        );
      })
    ) {
      return {
        ...prev,
        recompiledShapeCount: recompiled,
        reusedShapeCount: this.hits.length - recompiled,
      };
    }
    return {
      obbData: obb.data,
      obbCount: this.obbs.count,
      triData: tri.data,
      triVertexCount: this.tris.count,
      segData: seg.data,
      segCount: this.segments.count,
      circleData: circle.data,
      circleCount: this.circles.count,
      maxDrawRank: this.rank,
      shapeCount: this.hits.length,
      recompiledShapeCount: recompiled,
      reusedShapeCount: this.hits.length - recompiled,
      pickIdToAnnotationId: this.pickIds,
      candidateLabels: this.labels,
      revision: (prev?.revision ?? 0) + 1,
      dirtyRanges: {
        obbData: obb.dirty,
        triData: tri.dirty,
        segData: seg.dirty,
        circleData: circle.dirty,
      },
    };
  }
}

export class IncrementalVectorScenePacker {
  private geometryCache = new Map<string, GeometryCacheEntry>();
  private readonly geometryByRef = new WeakMap<object, GeometryCacheEntry>();
  private slots = new Map<string, DrawSlot>();
  private result: PackedVectorSceneBuffers | null = null;
  private hitEntries: HitTestableEntry[] = [];
  private schema: KeypointSchema | null | undefined;
  private imageWidth = 0;
  private imageHeight = 0;

  private finishScene(
    writer: VectorSceneWriter,
    geometryCache: Map<string, GeometryCacheEntry>,
    input: Pick<VectorScenePackInput, "keypointSchema" | "imgW" | "imgH">,
    recompiled: number,
  ): PackedVectorSceneBuffers {
    this.geometryCache = geometryCache;
    this.slots = writer.slots;
    this.hitEntries = writer.hits;
    this.schema = input.keypointSchema;
    const dimensionsChanged = this.imageWidth !== input.imgW || this.imageHeight !== input.imgH;
    this.imageWidth = input.imgW;
    this.imageHeight = input.imgH;
    this.result = writer.finish(recompiled, dimensionsChanged);
    return this.result;
  }

  private resolveTemplate<T extends object>(
    key: string,
    source: T,
    toGeometry: (value: T) => ShapeGeometry,
    next: Map<string, GeometryCacheEntry>,
  ): { template: ShapeTemplate; compiled: boolean } {
    const byRef = this.geometryByRef.get(source);
    if (byRef) {
      next.set(key, byRef);
      return { template: byRef.template, compiled: false };
    }
    const previous = this.geometryCache.get(key);
    const geometry = toGeometry(source);
    const reusable = previous && geometryEqual(previous.geometry, geometry);
    const template = reusable ? previous.template : compileTemplate(geometry);
    const result = { geometry, template };
    this.geometryByRef.set(source, result);
    next.set(key, result);
    return { template, compiled: !reusable };
  }

  packImageScene(input: VectorScenePackInput): PackedVectorSceneBuffers {
    const {
      imgW,
      imgH,
      visual,
      fadedOpacity,
      objectColorState,
      colorConfig,
      keypointSchema,
      aiBoxes,
      fadedAiIds,
      visibleSortedUserBoxes,
      selectedIds,
      siblingHighlightChildBoxes,
      excludedIds,
      startingDrawRank = 0,
      startingPickId = 1,
    } = input;
    const writer = new VectorSceneWriter(
      this.result,
      this.slots,
      keypointSchema,
      this.schema === keypointSchema,
      startingDrawRank,
      startingPickId,
    );
    const nextGeometry = new Map<string, GeometryCacheEntry>();
    let recompiled = 0;

    const append = (b: Annotation | AiBox, isAi: boolean) => {
      if (excludedIds.has(b.id) || ("geometry" in b && b.geometry?.type === "raster_mask")) return;
      const key = `${isAi ? "ai" : "image"}:${b.id}`;
      const { template, compiled } = this.resolveTemplate(key, b, annotationGeometry, nextGeometry);
      if (compiled) recompiled++;
      const faded = isAi && fadedAiIds?.has(b.id);
      const occluded = !isAi && "occluded" in b && b.occluded;
      const selected = !isAi && (selectedIds?.has(b.id) ?? false);
      const opacity = faded ? fadedOpacity : occluded ? 0.5 : 1;
      const color = resolveObjectColorForCanvas(b.id, b.cls, objectColorState, colorConfig);
      writer.appendShape(
        key,
        template,
        {
          color,
          opacity,
          strokeWidth: strokeWidthFor(selected, visual),
          fillOpacity: fillAlpha(selected, visual),
          dashOn: isAi || occluded ? 4 : 0,
          dashOff: isAi || occluded ? 3 : 0,
        },
        b.id,
      );
      if (!faded && shouldShowLabel(selected, visual.labelVisibility)) {
        const predictionSource = "predictionSource" in b ? b.predictionSource : undefined;
        writer.labels.push({
          id: b.id,
          text: buildLabelText(
            {
              className: displayClassName(b.cls),
              instanceId: null,
              confidence: b.conf,
              attributes: b.attributes ?? null,
              sourcePrefix: isAi ? `✦ ${predictionSourceLabel(predictionSource)} ` : undefined,
            },
            isAi ? visual.labelContent.ai : visual.labelContent.single,
          ),
          color,
          anchorXNorm: template.anchor?.[0] ?? b.x,
          anchorYNorm: template.anchor?.[1] ?? b.y,
          opacity,
          selected,
        });
      }
    };

    for (const b of aiBoxes) append(b, true);
    for (const b of visibleSortedUserBoxes) append(b, false);

    if (siblingHighlightChildBoxes?.length) {
      const padX = imgW > 0 ? 6 / imgW : 0;
      const padY = imgH > 0 ? 6 / imgH : 0;
      for (const sib of siblingHighlightChildBoxes) {
        const key = `sibling:${sib.id}`;
        const bounds = {
          x: sib.x - padX,
          y: sib.y - padY,
          w: sib.w + 2 * padX,
          h: sib.h + 2 * padY,
        };
        const { template } = this.resolveTemplate(key, bounds, boxGeometry, nextGeometry);
        writer.appendShape(key, template, {
          color: SIBLING_HIGHLIGHT_COLOR,
          opacity: 1,
          strokeWidth: 2,
          fillOpacity: 0,
          dashOn: 2,
          dashOff: 2,
        });
      }
    }

    return this.finishScene(writer, nextGeometry, input, recompiled);
  }

  packVideoScene(input: VideoVectorScenePackInput): PackedVectorSceneBuffers {
    const {
      visual,
      keypointSchema,
      entries,
      previews,
      ghost,
      carryOverGhosts,
      occludedDotFillHex,
      excludedIds,
      startingDrawRank = 0,
    } = input;
    const writer = new VectorSceneWriter(
      this.result,
      this.slots,
      keypointSchema,
      this.schema === keypointSchema,
      startingDrawRank,
      1,
    );
    const nextGeometry = new Map<string, GeometryCacheEntry>();
    let recompiled = 0;

    for (const preview of previews) writer.appendPreview(preview, occludedDotFillHex);

    for (const entry of entries) {
      if (excludedIds.has(entry.id)) continue;
      const key = `video:${entry.key}`;
      const { template, compiled } = this.resolveTemplate(key, entry, videoGeometry, nextGeometry);
      if (compiled) recompiled++;
      writer.appendShape(
        key,
        template,
        {
          color: entry.color,
          opacity: 1,
          strokeWidth: strokeWidthFor(entry.selected, visual),
          fillOpacity: fillAlpha(entry.selected, visual),
          dashOn: entry.dashed ? 6 : 0,
          dashOff: entry.dashed ? 4 : 0,
          keypointRadius: entry.selected ? 5 : 4,
          keypointStrokeWidth: 1.5,
        },
        entry.id,
      );
    }

    const strokeWidth = strokeWidthFor(false, visual);
    const appendGhost = (
      key: string,
      value: VideoGhostView,
      opacity: number,
      dashOn: number,
      dashOff: number,
    ) => {
      const paint = {
        color: value.color,
        opacity,
        strokeWidth,
        fillOpacity: 0.05,
        dashOn,
        dashOff,
      };
      if (value.points && value.points.length >= 2) {
        writer.appendGhostOutline(value.points, value.open, paint, key);
      } else {
        const { template } = this.resolveTemplate(key, value.geom, boxGeometry, nextGeometry);
        writer.appendShape(key, template, paint);
      }
    };
    if (ghost) appendGhost(`ghost:${ghost.id}`, ghost, 0.6, 6, 4);
    if (carryOverGhosts) {
      for (const carry of carryOverGhosts) appendGhost(`carry:${carry.id}`, carry, 0.34, 3, 5);
    }

    return this.finishScene(writer, nextGeometry, input, recompiled);
  }

  pickExactAtNormalizedPoint(
    normX: number,
    normY: number,
    imgW: number,
    imgH: number,
    scale: number,
  ): { annotationId: string; pickId: number; drawRank: number } | null {
    if (imgW <= 0 || imgH <= 0 || scale <= 0) return null;
    const pxW = imgW * scale;
    const pxH = imgH * scale;
    const px = normX * pxW;
    const py = normY * pxH;
    const edges = this.schema?.edges ?? EMPTY_KEYPOINT_EDGES;

    for (let i = this.hitEntries.length - 1; i >= 0; i--) {
      const { template, paint, annotationId, pickId, drawRank } = this.hitEntries[i];
      const halfStroke = paint.strokeWidth * 0.5;
      if (template.kind === "obb") {
        const [cx, cy, w, h] = template.box;
        const dx = px - cx * pxW;
        const dy = py - cy * pxH;
        const cw = Math.max(w * pxW * 0.5, 0.5);
        const ch = Math.max(h * pxH * 0.5, 0.5);
        const margin = halfStroke + 1.5;
        const { cos, sin } = template;
        if (
          Math.abs(dx) > cw * Math.abs(cos) + ch * Math.abs(sin) + margin ||
          Math.abs(dy) > cw * Math.abs(sin) + ch * Math.abs(cos) + margin
        )
          continue;
        const x = Math.max(0, Math.abs(dx * cos + dy * sin) - cw);
        const y = Math.max(0, Math.abs(-dx * sin + dy * cos) - ch);
        if (x * x + y * y <= margin * margin) return { annotationId, pickId, drawRank };
        continue;
      }

      const nodeHitRadius = Math.max(
        8.5,
        (paint.keypointRadius ?? 4) + (paint.keypointStrokeWidth ?? paint.strokeWidth) * 0.5,
      );
      const hitWidth = Math.max(halfStroke, template.kind === "polygon" ? 2 : 5);
      const margin = template.kind === "keypoint" ? Math.max(hitWidth, nodeHitRadius) : hitWidth;
      const [minX, minY, maxX, maxY] = template.bounds;
      if (
        px < minX * pxW - margin ||
        px > maxX * pxW + margin ||
        py < minY * pxH - margin ||
        py > maxY * pxH + margin
      )
        continue;

      if (
        template.kind === "polygon" &&
        pointInTriangulatedCoords(normX, normY, template.triangles)
      ) {
        return { annotationId, pickId, drawRank };
      }
      if (template.kind === "polygon" || template.kind === "polyline") {
        const coords = template.segments;
        for (let j = 0; j < coords.length; j += 4) {
          if (
            distanceToSegmentSq(
              px,
              py,
              coords[j] * pxW,
              coords[j + 1] * pxH,
              coords[j + 2] * pxW,
              coords[j + 3] * pxH,
            ) <=
            hitWidth * hitWidth
          ) {
            return { annotationId, pickId, drawRank };
          }
        }
      } else {
        for (const p of template.points) {
          if (!p.v) continue;
          const dx = px - p.x * pxW;
          const dy = py - p.y * pxH;
          if (dx * dx + dy * dy <= nodeHitRadius * nodeHitRadius)
            return { annotationId, pickId, drawRank };
        }
        for (const [from, to] of edges) {
          const a = template.points[from];
          const b = template.points[to];
          if (!a?.v || !b?.v) continue;
          if (
            distanceToSegmentSq(px, py, a.x * pxW, a.y * pxH, b.x * pxW, b.y * pxH) <=
            hitWidth * hitWidth
          ) {
            return { annotationId, pickId, drawRank };
          }
        }
      }
    }
    return null;
  }
}

export function selectDeclutteredLabels(options: {
  readonly candidates: readonly GpuDeclutteredLabelItem[];
  readonly imgW: number;
  readonly imgH: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly maxLabels?: number;
  readonly hoveredId?: string | null;
}): GpuDeclutteredLabelItem[] {
  const {
    candidates,
    imgW,
    imgH,
    panX,
    panY,
    scale,
    canvasWidth,
    canvasHeight,
    maxLabels = 64,
    hoveredId = null,
  } = options;
  if (maxLabels <= 0 || candidates.length === 0 || canvasWidth <= 0 || canvasHeight <= 0) return [];

  const cellW = 72;
  const cellH = 24;
  const cols = Math.max(1, Math.ceil(canvasWidth / cellW));
  const occupied = new Set<number>();
  const selected: GpuDeclutteredLabelItem[] = [];

  if (hoveredId) {
    const hovered = candidates.find((c) => c.id === hoveredId);
    if (hovered) {
      const sx = hovered.anchorXNorm * imgW * scale + panX;
      const sy = hovered.anchorYNorm * imgH * scale + panY;
      const gx = Math.floor(sx / cellW);
      const gy = Math.floor(sy / cellH);
      occupied.add(gy * cols + gx);
      selected.push(hovered);
    }
  }

  const include = (item: GpuDeclutteredLabelItem) => {
    if (item.id === hoveredId) return;
    const sx = item.anchorXNorm * imgW * scale + panX;
    const sy = item.anchorYNorm * imgH * scale + panY;
    if (sx < -80 || sy < -24 || sx > canvasWidth + 40 || sy > canvasHeight + 24) return;
    const gx = Math.floor(sx / cellW);
    const gy = Math.floor(sy / cellH);
    const cellKey = gy * cols + gx;
    if (occupied.has(cellKey)) return;
    occupied.add(cellKey);
    selected.push(item);
  };
  for (let i = candidates.length - 1; i >= 0 && selected.length < maxLabels; i--) {
    if (candidates[i].selected) include(candidates[i]);
  }
  const stride = Math.max(1, Math.floor(candidates.length / 1024));
  for (let i = candidates.length - 1; i >= 0 && selected.length < maxLabels; i -= stride) {
    if (!candidates[i].selected) include(candidates[i]);
  }

  return selected;
}
