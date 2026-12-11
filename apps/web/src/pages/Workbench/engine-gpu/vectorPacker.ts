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

interface CachedShapeTemplate {
  readonly geomSignature: string;
  readonly kind: "obb" | "polygon" | "polyline" | "keypoint";
  readonly triCoords: Float32Array;
  readonly ringSegments: Float32Array;
  readonly obbBase: readonly [number, number, number, number, number] | null;
  readonly keypoints: readonly Keypoint[] | null;
  readonly anchorNorm: readonly [number, number];
  readonly boundsNorm: readonly [number, number, number, number];
}

interface HitTestableEntry {
  readonly annotationId: string;
  readonly pickId: number;
  readonly drawRank: number;
  readonly boundsNorm: readonly [number, number, number, number];
  readonly template: CachedShapeTemplate;
  readonly strokeHalfWorld: number;
}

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
}

function computePolygonSignature(
  points: ReadonlyArray<Pt2>,
  holes?: ReadonlyArray<ReadonlyArray<Pt2>>,
  multi?: ReadonlyArray<PolygonRing>,
): string {
  const parts: string[] = [`p:${points.length}`];
  if (points.length > 0) {
    const first = points[0];
    const mid = points[points.length >> 1];
    const last = points[points.length - 1];
    let sumX = 0;
    let sumY = 0;
    for (let i = 0; i < points.length; i += 1) {
      sumX += points[i][0] * ((i & 7) + 1);
      sumY += points[i][1] * (((i + 3) & 7) + 1);
    }
    parts.push(
      `${first[0].toFixed(6)},${first[1].toFixed(6)}`,
      `${mid[0].toFixed(6)},${mid[1].toFixed(6)}`,
      `${last[0].toFixed(6)},${last[1].toFixed(6)}`,
      `${sumX.toFixed(6)},${sumY.toFixed(6)}`,
    );
  }
  if (holes && holes.length > 0) {
    parts.push(`h:${holes.length}`);
    for (const h of holes) {
      parts.push(`${h.length}:${h[0]?.[0]?.toFixed(5) ?? 0},${h[0]?.[1]?.toFixed(5) ?? 0}`);
    }
  }
  if (multi && multi.length > 0) {
    parts.push(`m:${multi.length}`);
    for (const m of multi) {
      parts.push(`${m.points.length}:${m.holes?.length ?? 0}:${m.points[0]?.[0]?.toFixed(5) ?? 0}`);
    }
  }
  return parts.join("|");
}

function buildPolygonOutline(
  { loops, vertexCount }: PolygonLoops,
  fallbackBounds: CachedShapeTemplate["boundsNorm"],
): Pick<CachedShapeTemplate, "ringSegments" | "boundsNorm"> {
  const segmentLimit = Math.min(vertexCount, MAX_POLYGON_OUTLINE_VERTICES);
  const ringSegments = new Float32Array(segmentLimit * 4);
  if (segmentLimit === 0) return { ringSegments, boundsNorm: fallbackBounds };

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
    ringSegments: cursor === ringSegments.length ? ringSegments : ringSegments.subarray(0, cursor),
    boundsNorm: [minX, minY, maxX, maxY],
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

function computePointsBounds(
  pts: ReadonlyArray<Pt2>,
  fallback: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  if (pts.length === 0) return fallback;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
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

export class IncrementalVectorScenePacker {
  private readonly refTemplateCache = new WeakMap<object, CachedShapeTemplate>();
  private readonly templateCache = new Map<string, CachedShapeTemplate>();
  private obbBuf = new ArrayBuffer(1024 * OBB_STRIDE_FLOATS * 4);
  private triBuf = new ArrayBuffer(4096 * TRI_VERTEX_STRIDE_FLOATS * 4);
  private segBuf = new ArrayBuffer(4096 * SEG_STRIDE_FLOATS * 4);
  private circleBuf = new ArrayBuffer(512 * CIRCLE_STRIDE_FLOATS * 4);

  private lastSignature = "";
  private lastResult: PackedVectorSceneBuffers | null = null;
  private hitEntries: HitTestableEntry[] = [];
  private keypointEdges: readonly (readonly [number, number])[] = [];
  private revisionCounter = 0;

  private ensureScratch(
    obbCount: number,
    triVertCount: number,
    segCount: number,
    circleCount: number,
  ): void {
    const obbBytes = Math.max(1, obbCount) * OBB_STRIDE_FLOATS * 4;
    if (this.obbBuf.byteLength < obbBytes) {
      let next = this.obbBuf.byteLength;
      while (next < obbBytes) next *= 2;
      this.obbBuf = new ArrayBuffer(next);
    }
    const triBytes = Math.max(1, triVertCount) * TRI_VERTEX_STRIDE_FLOATS * 4;
    if (this.triBuf.byteLength < triBytes) {
      let next = this.triBuf.byteLength;
      while (next < triBytes) next *= 2;
      this.triBuf = new ArrayBuffer(next);
    }
    const segBytes = Math.max(1, segCount) * SEG_STRIDE_FLOATS * 4;
    if (this.segBuf.byteLength < segBytes) {
      let next = this.segBuf.byteLength;
      while (next < segBytes) next *= 2;
      this.segBuf = new ArrayBuffer(next);
    }
    const circleBytes = Math.max(1, circleCount) * CIRCLE_STRIDE_FLOATS * 4;
    if (this.circleBuf.byteLength < circleBytes) {
      let next = this.circleBuf.byteLength;
      while (next < circleBytes) next *= 2;
      this.circleBuf = new ArrayBuffer(next);
    }
  }

  private resolveTemplateForAnnotation(b: Annotation | AiBox): {
    template: CachedShapeTemplate;
    recompiled: boolean;
  } {
    const byRef = this.refTemplateCache.get(b);
    if (byRef) {
      return { template: byRef, recompiled: false };
    }
    if ("geometry" in b && b.geometry?.type === "rotated_bbox") {
      const g: RotatedBboxGeometry = b.geometry;
      const sig = `rbox:${g.cx.toFixed(6)},${g.cy.toFixed(6)},${g.w.toFixed(6)},${g.h.toFixed(6)},${g.angle.toFixed(4)}`;
      const cached = this.templateCache.get(b.id);
      if (cached && cached.geomSignature === sig) {
        this.refTemplateCache.set(b, cached);
        return { template: cached, recompiled: false };
      }
      const rad = (g.angle * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const ex = (g.w * cos + g.h * sin) * 0.5;
      const ey = (g.w * sin + g.h * cos) * 0.5;
      const template: CachedShapeTemplate = {
        geomSignature: sig,
        kind: "obb",
        triCoords: new Float32Array(0),
        ringSegments: new Float32Array(0),
        obbBase: [g.cx, g.cy, g.w, g.h, rad],
        keypoints: null,
        anchorNorm: [g.cx - g.w * 0.5, g.cy - g.h * 0.5],
        boundsNorm: [g.cx - ex, g.cy - ey, g.cx + ex, g.cy + ey],
      };
      this.templateCache.set(b.id, template);
      this.refTemplateCache.set(b, template);
      return { template, recompiled: true };
    }

    if (b.polyline && b.polyline.length >= 2) {
      const pts = b.polyline as ReadonlyArray<Pt2>;
      const sig = `line:${computePolygonSignature(pts)}`;
      const cached = this.templateCache.get(b.id);
      if (cached && cached.geomSignature === sig) {
        this.refTemplateCache.set(b, cached);
        return { template: cached, recompiled: false };
      }
      const template: CachedShapeTemplate = {
        geomSignature: sig,
        kind: "polyline",
        triCoords: new Float32Array(0),
        ringSegments: buildOpenSegments(pts),
        obbBase: null,
        keypoints: null,
        anchorNorm: pts[0],
        boundsNorm: computePointsBounds(pts, [b.x, b.y, b.x + b.w, b.y + b.h]),
      };
      this.templateCache.set(b.id, template);
      this.refTemplateCache.set(b, template);
      return { template, recompiled: true };
    }

    if ("geometry" in b && b.geometry?.type === "keypoint") {
      const kps = b.keypoints ?? [];
      const sigParts = [`kp:${kps.length}`];
      for (const p of kps) sigParts.push(`${p.x.toFixed(5)},${p.y.toFixed(5)},${p.v}`);
      const sig = sigParts.join("|");
      const cached = this.templateCache.get(b.id);
      if (cached && cached.geomSignature === sig) {
        this.refTemplateCache.set(b, cached);
        return { template: cached, recompiled: false };
      }
      const anchor = kps.find((p) => p.v > 0);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of kps) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      const boundsNorm: readonly [number, number, number, number] = Number.isFinite(minX)
        ? [minX, minY, maxX, maxY]
        : [b.x, b.y, b.x + b.w, b.y + b.h];
      const template: CachedShapeTemplate = {
        geomSignature: sig,
        kind: "keypoint",
        triCoords: new Float32Array(0),
        ringSegments: new Float32Array(0),
        obbBase: null,
        keypoints: kps,
        anchorNorm: [anchor?.x ?? b.x, anchor?.y ?? b.y],
        boundsNorm,
      };
      this.templateCache.set(b.id, template);
      this.refTemplateCache.set(b, template);
      return { template, recompiled: true };
    }

    if ((b.polygon && b.polygon.length >= 3) || (b.multiPolygon && b.multiPolygon.length > 0)) {
      const pts = b.polygon ?? [];
      const multi = b.multiPolygon;
      const outerRings = multi?.length ? multi : [{ points: pts, holes: b.holes }];
      const polygon = inspectPolygonLoops(outerRings);
      let sig = "";
      if (!polygon.overBudget) {
        sig = multi?.length
          ? `poly:${computePolygonSignature([], undefined, multi)}`
          : `poly:${computePolygonSignature(pts, b.holes)}`;
      }
      const cached = sig ? this.templateCache.get(b.id) : undefined;
      if (cached && cached.geomSignature === sig) {
        this.refTemplateCache.set(b, cached);
        return { template: cached, recompiled: false };
      }
      const firstPt = outerRings[0]?.points[0] ?? pts[0] ?? [b.x, b.y];
      const template: CachedShapeTemplate = {
        geomSignature: sig,
        kind: "polygon",
        triCoords: triangulatePolygonLoops(polygon),
        ...buildPolygonOutline(polygon, [b.x, b.y, b.x + b.w, b.y + b.h]),
        obbBase: null,
        keypoints: null,
        anchorNorm: [firstPt[0], firstPt[1]],
      };
      if (sig) this.templateCache.set(b.id, template);
      this.refTemplateCache.set(b, template);
      return { template, recompiled: true };
    }

    const sig = `box:${b.x.toFixed(6)},${b.y.toFixed(6)},${b.w.toFixed(6)},${b.h.toFixed(6)}`;
    const cached = this.templateCache.get(b.id);
    if (cached && cached.geomSignature === sig) {
      this.refTemplateCache.set(b, cached);
      return { template: cached, recompiled: false };
    }
    const template: CachedShapeTemplate = {
      geomSignature: sig,
      kind: "obb",
      triCoords: new Float32Array(0),
      ringSegments: new Float32Array(0),
      obbBase: [b.x + b.w * 0.5, b.y + b.h * 0.5, b.w, b.h, 0],
      keypoints: null,
      anchorNorm: [b.x, b.y],
      boundsNorm: [b.x, b.y, b.x + b.w, b.y + b.h],
    };
    this.templateCache.set(b.id, template);
    this.refTemplateCache.set(b, template);
    return { template, recompiled: true };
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
      siblingHighlightChildBoxes = [],
      excludedIds,
      startingDrawRank = 0,
      startingPickId = 1,
    } = input;

    const edges = keypointSchema?.edges ?? [];
    this.keypointEdges = edges;

    const items: Array<{
      b: Annotation | AiBox;
      isAi: boolean;
      faded: boolean;
      occluded: boolean;
      template: CachedShapeTemplate;
    }> = [];

    let recompiled = 0;
    let reused = 0;
    let obbTotal = 0;
    let triVertTotal = 0;
    let segTotal = 0;
    let circleTotal = 0;

    const enqueue = (b: Annotation | AiBox, isAi: boolean) => {
      if (excludedIds.has(b.id)) return;
      if ("geometry" in b && b.geometry?.type === "raster_mask") return;
      const { template, recompiled: didCompile } = this.resolveTemplateForAnnotation(b);
      if (didCompile) recompiled += 1;
      else reused += 1;

      if (template.kind === "obb") {
        obbTotal += 1;
      } else if (template.kind === "polygon") {
        triVertTotal += template.triCoords.length / 2;
        segTotal += template.ringSegments.length / 4;
      } else if (template.kind === "polyline") {
        segTotal += template.ringSegments.length / 4;
      } else if (template.kind === "keypoint") {
        const kps = template.keypoints ?? [];
        circleTotal += kps.length;
        for (const [from, to] of edges) {
          const a = kps[from];
          const c = kps[to];
          if (a && c && a.v > 0 && c.v > 0) segTotal += 1;
        }
      }

      items.push({
        b,
        isAi,
        faded: isAi ? (fadedAiIds?.has(b.id) ?? false) : false,
        occluded: !isAi && Boolean((b as Annotation).occluded),
        template,
      });
    };

    for (const ai of aiBoxes) enqueue(ai, true);
    for (const u of visibleSortedUserBoxes) enqueue(u, false);
    obbTotal += siblingHighlightChildBoxes.length;

    const sceneSig = [
      imgW,
      imgH,
      visual.strokeWidth,
      visual.fillOpacity,
      visual.labelVisibility,
      visual.labelContent.single.join(","),
      visual.labelContent.ai.join(","),
      fadedOpacity,
      objectColorState.mode,
      startingDrawRank,
      startingPickId,
      items.length,
      siblingHighlightChildBoxes.length,
      recompiled,
      items.length > 0 ? items[0].b.id : "",
      items.length > 0 ? items[items.length - 1].b.id : "",
      [...excludedIds].join(","),
    ].join("|");

    if (recompiled === 0 && this.lastResult && this.lastSignature === sceneSig) {
      return {
        ...this.lastResult,
        recompiledShapeCount: 0,
        reusedShapeCount: reused,
      };
    }

    this.ensureScratch(obbTotal, triVertTotal, segTotal, circleTotal);
    const obbF32 = new Float32Array(this.obbBuf, 0, Math.max(1, obbTotal) * OBB_STRIDE_FLOATS);
    const obbU32 = new Uint32Array(this.obbBuf, 0, Math.max(1, obbTotal) * OBB_STRIDE_FLOATS);
    const triF32 = new Float32Array(
      this.triBuf,
      0,
      Math.max(1, triVertTotal) * TRI_VERTEX_STRIDE_FLOATS,
    );
    const triU32 = new Uint32Array(
      this.triBuf,
      0,
      Math.max(1, triVertTotal) * TRI_VERTEX_STRIDE_FLOATS,
    );
    const segF32 = new Float32Array(this.segBuf, 0, Math.max(1, segTotal) * SEG_STRIDE_FLOATS);
    const segU32 = new Uint32Array(this.segBuf, 0, Math.max(1, segTotal) * SEG_STRIDE_FLOATS);
    const cirF32 = new Float32Array(
      this.circleBuf,
      0,
      Math.max(1, circleTotal) * CIRCLE_STRIDE_FLOATS,
    );
    const cirU32 = new Uint32Array(
      this.circleBuf,
      0,
      Math.max(1, circleTotal) * CIRCLE_STRIDE_FLOATS,
    );

    let obbCursor = 0;
    let triCursor = 0;
    let segCursor = 0;
    let cirCursor = 0;
    let drawRank = startingDrawRank;
    const pickIdToAnnotationId: string[] = new Array(startingPickId).fill("");
    const candidateLabels: GpuDeclutteredLabelItem[] = [];
    const nextHits: HitTestableEntry[] = [];

    const baseStrokePx = strokeWidthFor(false, visual);
    const baseFillAlpha = fillAlpha(false, visual);
    const showUnselectedLabels = shouldShowLabel(false, visual.labelVisibility);
    const minImgDim = Math.max(1, Math.min(imgW, imgH));

    for (let idx = 0; idx < items.length; idx += 1) {
      const { b, isAi, faded, occluded, template } = items[idx];
      const pickId = pickIdToAnnotationId.length;
      pickIdToAnnotationId.push(b.id);
      drawRank += 1;

      const colorHex = resolveObjectColorForCanvas(b.id, b.cls, objectColorState, colorConfig);
      const rgb = parseCssColorToRgbBytes(colorHex);
      const opacityFactor = faded ? fadedOpacity : occluded ? 0.5 : 1;
      const strokeU32 = packPremultipliedRgbaU32(rgb, opacityFactor);
      const fillU32 = packPremultipliedRgbaU32(rgb, baseFillAlpha * opacityFactor);
      const dashed = isAi || occluded;
      const dashOn = dashed ? 4 : 0;
      const dashOff = dashed ? 3 : 0;

      if (template.kind === "obb" && template.obbBase) {
        const base = obbCursor * OBB_STRIDE_FLOATS;
        obbF32[base] = template.obbBase[0];
        obbF32[base + 1] = template.obbBase[1];
        obbF32[base + 2] = template.obbBase[2];
        obbF32[base + 3] = template.obbBase[3];
        obbF32[base + 4] = template.obbBase[4];
        obbF32[base + 5] = baseStrokePx;
        obbU32[base + 6] = fillU32;
        obbU32[base + 7] = strokeU32;
        obbF32[base + 8] = dashOn;
        obbF32[base + 9] = dashOff;
        obbU32[base + 10] = pickId;
        obbU32[base + 11] = drawRank;
        obbCursor += 1;
      } else if (template.kind === "polygon") {
        const coords = template.triCoords;
        for (let t = 0; t + 1 < coords.length; t += 2) {
          const base = triCursor * TRI_VERTEX_STRIDE_FLOATS;
          triF32[base] = coords[t];
          triF32[base + 1] = coords[t + 1];
          triU32[base + 2] = fillU32;
          triU32[base + 3] = pickId;
          triU32[base + 4] = drawRank;
          triU32[base + 5] = 0;
          triF32[base + 6] = 0;
          triF32[base + 7] = 0;
          triCursor += 1;
        }
        const segs = template.ringSegments;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = segs[s];
          segF32[base + 1] = segs[s + 1];
          segF32[base + 2] = segs[s + 2];
          segF32[base + 3] = segs[s + 3];
          segU32[base + 4] = strokeU32;
          segF32[base + 5] = baseStrokePx;
          segF32[base + 6] = dashOn;
          segF32[base + 7] = dashOff;
          segF32[base + 8] = Math.max(baseStrokePx * 0.5, 2);
          segU32[base + 9] = pickId;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
      } else if (template.kind === "polyline") {
        const segs = template.ringSegments;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = segs[s];
          segF32[base + 1] = segs[s + 1];
          segF32[base + 2] = segs[s + 2];
          segF32[base + 3] = segs[s + 3];
          segU32[base + 4] = strokeU32;
          segF32[base + 5] = baseStrokePx;
          segF32[base + 6] = dashOn;
          segF32[base + 7] = dashOff;
          segF32[base + 8] = 5;
          segU32[base + 9] = pickId;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
      } else if (template.kind === "keypoint" && template.keypoints) {
        const kps = template.keypoints;
        for (const [from, to] of edges) {
          const a = kps[from];
          const c = kps[to];
          if (!a || !c || a.v === 0 || c.v === 0) continue;
          const edgeAlpha = (a.v === 1 || c.v === 1 ? 0.6 : 1) * opacityFactor;
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = a.x;
          segF32[base + 1] = a.y;
          segF32[base + 2] = c.x;
          segF32[base + 3] = c.y;
          segU32[base + 4] = packPremultipliedRgbaU32(rgb, edgeAlpha);
          segF32[base + 5] = baseStrokePx;
          segF32[base + 6] = 0;
          segF32[base + 7] = 0;
          segF32[base + 8] = 0;
          segU32[base + 9] = 0;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
        for (let k = 0; k < kps.length; k += 1) {
          const p = kps[k];
          const nodeColor = keypointColorByIndex(k, keypointSchema);
          const nodeRgb = parseCssColorToRgbBytes(nodeColor);
          const base = cirCursor * CIRCLE_STRIDE_FLOATS;
          cirF32[base] = p.x;
          cirF32[base + 1] = p.y;
          if (p.v === 0) {
            cirF32[base + 2] = 2.4;
            cirF32[base + 3] = 0;
            cirU32[base + 4] = packPremultipliedRgbaU32(nodeRgb, 0.25 * opacityFactor);
            cirU32[base + 5] = 0;
            cirF32[base + 6] = 0;
            cirU32[base + 7] = 0;
          } else {
            cirF32[base + 2] = 4;
            cirF32[base + 3] = baseStrokePx;
            cirU32[base + 4] =
              p.v === 2
                ? packPremultipliedRgbaU32(nodeRgb, opacityFactor)
                : packPremultipliedRgbaU32([255, 255, 255], opacityFactor);
            cirU32[base + 5] = packPremultipliedRgbaU32(nodeRgb, opacityFactor);
            cirF32[base + 6] = 8.5;
            cirU32[base + 7] = pickId;
          }
          cirU32[base + 8] = drawRank;
          cirU32[base + 9] = 0;
          cirF32[base + 10] = 0;
          cirF32[base + 11] = 0;
          cirCursor += 1;
        }
      }

      nextHits.push({
        annotationId: b.id,
        pickId,
        drawRank,
        boundsNorm: template.boundsNorm,
        template,
        strokeHalfWorld: Math.max(baseStrokePx * 0.5, 5) / minImgDim,
      });

      if (showUnselectedLabels && !(isAi && faded)) {
        const predictionSource = (b as Partial<AiBox>).predictionSource ?? null;
        const text = buildLabelText(
          {
            className: displayClassName(b.cls),
            instanceId: null,
            confidence: b.conf,
            attributes: (b as { attributes?: Record<string, unknown> }).attributes ?? null,
            sourcePrefix: isAi ? `✦ ${predictionSourceLabel(predictionSource)} ` : undefined,
          },
          isAi ? visual.labelContent.ai : visual.labelContent.single,
        );
        candidateLabels.push({
          id: b.id,
          text,
          color: colorHex,
          anchorXNorm: template.anchorNorm[0],
          anchorYNorm: template.anchorNorm[1],
          opacity: opacityFactor,
        });
      }
    }

    const sibRgb = parseCssColorToRgbBytes(SIBLING_HIGHLIGHT_COLOR);
    const sibStroke = packPremultipliedRgbaU32(sibRgb, 1);
    for (const sib of siblingHighlightChildBoxes) {
      drawRank += 1;
      const padX = imgW > 0 ? 6 / imgW : 0;
      const padY = imgH > 0 ? 6 / imgH : 0;
      const base = obbCursor * OBB_STRIDE_FLOATS;
      obbF32[base] = sib.x + sib.w * 0.5;
      obbF32[base + 1] = sib.y + sib.h * 0.5;
      obbF32[base + 2] = sib.w + padX * 2;
      obbF32[base + 3] = sib.h + padY * 2;
      obbF32[base + 4] = 0;
      obbF32[base + 5] = 2;
      obbU32[base + 6] = 0;
      obbU32[base + 7] = sibStroke;
      obbF32[base + 8] = 2;
      obbF32[base + 9] = 2;
      obbU32[base + 10] = 0;
      obbU32[base + 11] = drawRank;
      obbCursor += 1;
    }

    this.hitEntries = nextHits;
    this.revisionCounter += 1;
    this.lastSignature = sceneSig;
    this.lastResult = {
      obbData: this.obbBuf.slice(0, Math.max(1, obbCursor) * OBB_STRIDE_FLOATS * 4),
      obbCount: obbCursor,
      triData: this.triBuf.slice(0, Math.max(1, triCursor) * TRI_VERTEX_STRIDE_FLOATS * 4),
      triVertexCount: triCursor,
      segData: this.segBuf.slice(0, Math.max(1, segCursor) * SEG_STRIDE_FLOATS * 4),
      segCount: segCursor,
      circleData: this.circleBuf.slice(0, Math.max(1, cirCursor) * CIRCLE_STRIDE_FLOATS * 4),
      circleCount: cirCursor,
      maxDrawRank: drawRank,
      shapeCount: items.length,
      recompiledShapeCount: recompiled,
      reusedShapeCount: reused,
      pickIdToAnnotationId,
      candidateLabels,
      revision: this.revisionCounter,
    };
    return this.lastResult;
  }

  packVideoScene(input: VideoVectorScenePackInput): PackedVectorSceneBuffers {
    const {
      imgW,
      imgH,
      visual,
      keypointSchema,
      entries,
      previews,
      ghost,
      carryOverGhosts = [],
      occludedDotFillHex,
      excludedIds,
      startingDrawRank = 0,
    } = input;

    const edges = keypointSchema?.edges ?? [];
    this.keypointEdges = edges;

    let obbTotal = 0;
    let triVertTotal = 0;
    let segTotal = 0;
    let circleTotal = 0;
    let recompiled = 0;
    let reused = 0;

    for (const pv of previews) {
      if (pv.points.length >= 2) segTotal += pv.points.length - 1;
      if (pv.selected) circleTotal += pv.points.length;
    }

    const activeEntries: Array<{ entry: VideoEntryView; template: CachedShapeTemplate }> = [];
    for (const e of entries) {
      if (excludedIds.has(e.id)) continue;
      let template: CachedShapeTemplate;
      if (e.rotatedBbox) {
        const g = e.rotatedBbox;
        const sig = `vrbox:${g.cx.toFixed(6)},${g.cy.toFixed(6)},${g.w.toFixed(6)},${g.h.toFixed(6)},${g.angle.toFixed(4)}`;
        const cached = this.templateCache.get(e.key);
        if (cached && cached.geomSignature === sig) {
          template = cached;
          reused += 1;
        } else {
          const rad = (g.angle * Math.PI) / 180;
          template = {
            geomSignature: sig,
            kind: "obb",
            triCoords: new Float32Array(0),
            ringSegments: new Float32Array(0),
            obbBase: [g.cx, g.cy, g.w, g.h, rad],
            keypoints: null,
            anchorNorm: [g.cx - g.w * 0.5, g.cy - g.h * 0.5],
            boundsNorm: [g.cx - g.w, g.cy - g.h, g.cx + g.w, g.cy + g.h],
          };
          this.templateCache.set(e.key, template);
          recompiled += 1;
        }
        obbTotal += 1;
      } else if (e.keypoints) {
        const kps = e.keypoints;
        template = {
          geomSignature: `vkp:${kps.length}`,
          kind: "keypoint",
          triCoords: new Float32Array(0),
          ringSegments: new Float32Array(0),
          obbBase: null,
          keypoints: kps,
          anchorNorm: [e.geom.x, e.geom.y],
          boundsNorm: [e.geom.x, e.geom.y, e.geom.x + e.geom.w, e.geom.y + e.geom.h],
        };
        circleTotal += kps.length;
        for (const [from, to] of edges) {
          const a = kps[from];
          const c = kps[to];
          if (a && c && a.v > 0 && c.v > 0) segTotal += 1;
        }
      } else if (e.points && e.points.length >= (e.open ? 2 : 3)) {
        const pts = e.points as ReadonlyArray<Pt2>;
        if (e.open) {
          const sig = `vline:${computePolygonSignature(pts)}`;
          const cached = this.templateCache.get(e.key);
          if (cached && cached.geomSignature === sig) {
            template = cached;
            reused += 1;
          } else {
            template = {
              geomSignature: sig,
              kind: "polyline",
              triCoords: new Float32Array(0),
              ringSegments: buildOpenSegments(pts),
              obbBase: null,
              keypoints: null,
              anchorNorm: pts[0],
              boundsNorm: computePointsBounds(pts, [
                e.geom.x,
                e.geom.y,
                e.geom.x + e.geom.w,
                e.geom.y + e.geom.h,
              ]),
            };
            this.templateCache.set(e.key, template);
            recompiled += 1;
          }
          segTotal += template.ringSegments.length / 4;
        } else {
          const polygon = inspectPolygonLoops([{ points: pts, holes: e.holes }]);
          const sig = polygon.overBudget ? "" : `vpoly:${computePolygonSignature(pts, e.holes)}`;
          const cached = sig ? this.templateCache.get(e.key) : undefined;
          if (cached && cached.geomSignature === sig) {
            template = cached;
            reused += 1;
          } else {
            const { x, y, w, h } = e.geom;
            template = {
              geomSignature: sig,
              kind: "polygon",
              triCoords: triangulatePolygonLoops(polygon),
              ...buildPolygonOutline(polygon, [x, y, x + w, y + h]),
              obbBase: null,
              keypoints: null,
              anchorNorm: pts[0],
            };
            if (sig) this.templateCache.set(e.key, template);
            recompiled += 1;
          }
          triVertTotal += template.triCoords.length / 2;
          segTotal += template.ringSegments.length / 4;
        }
      } else {
        const sig = `vbox:${e.geom.x.toFixed(6)},${e.geom.y.toFixed(6)},${e.geom.w.toFixed(6)},${e.geom.h.toFixed(6)}`;
        const cached = this.templateCache.get(e.key);
        if (cached && cached.geomSignature === sig) {
          template = cached;
          reused += 1;
        } else {
          template = {
            geomSignature: sig,
            kind: "obb",
            triCoords: new Float32Array(0),
            ringSegments: new Float32Array(0),
            obbBase: [e.geom.x + e.geom.w * 0.5, e.geom.y + e.geom.h * 0.5, e.geom.w, e.geom.h, 0],
            keypoints: null,
            anchorNorm: [e.geom.x, e.geom.y],
            boundsNorm: [e.geom.x, e.geom.y, e.geom.x + e.geom.w, e.geom.y + e.geom.h],
          };
          this.templateCache.set(e.key, template);
          recompiled += 1;
        }
        obbTotal += 1;
      }
      activeEntries.push({ entry: e, template });
    }

    if (ghost) {
      if (ghost.points && ghost.points.length >= 2) {
        segTotal += ghost.open
          ? ghost.points.length - 1
          : Math.min(ghost.points.length, MAX_POLYGON_OUTLINE_VERTICES);
      } else {
        obbTotal += 1;
      }
    }
    for (const cg of carryOverGhosts) {
      if (cg.points && cg.points.length >= 2) {
        segTotal += cg.open
          ? cg.points.length - 1
          : Math.min(cg.points.length, MAX_POLYGON_OUTLINE_VERTICES);
      } else {
        obbTotal += 1;
      }
    }

    this.ensureScratch(obbTotal, triVertTotal, segTotal, circleTotal);
    const obbF32 = new Float32Array(this.obbBuf, 0, Math.max(1, obbTotal) * OBB_STRIDE_FLOATS);
    const obbU32 = new Uint32Array(this.obbBuf, 0, Math.max(1, obbTotal) * OBB_STRIDE_FLOATS);
    const triF32 = new Float32Array(
      this.triBuf,
      0,
      Math.max(1, triVertTotal) * TRI_VERTEX_STRIDE_FLOATS,
    );
    const triU32 = new Uint32Array(
      this.triBuf,
      0,
      Math.max(1, triVertTotal) * TRI_VERTEX_STRIDE_FLOATS,
    );
    const segF32 = new Float32Array(this.segBuf, 0, Math.max(1, segTotal) * SEG_STRIDE_FLOATS);
    const segU32 = new Uint32Array(this.segBuf, 0, Math.max(1, segTotal) * SEG_STRIDE_FLOATS);
    const cirF32 = new Float32Array(
      this.circleBuf,
      0,
      Math.max(1, circleTotal) * CIRCLE_STRIDE_FLOATS,
    );
    const cirU32 = new Uint32Array(
      this.circleBuf,
      0,
      Math.max(1, circleTotal) * CIRCLE_STRIDE_FLOATS,
    );

    let obbCursor = 0;
    let triCursor = 0;
    let segCursor = 0;
    let cirCursor = 0;
    let drawRank = startingDrawRank;
    const pickIdToAnnotationId: string[] = [""];
    const nextHits: HitTestableEntry[] = [];
    const occludedFillRgb = parseCssColorToRgbBytes(occludedDotFillHex);
    const minImgDim = Math.max(1, Math.min(imgW, imgH));

    for (const pv of previews) {
      const rgb = parseCssColorToRgbBytes(pv.color);
      const alpha = pv.selected ? 0.82 : 0.42;
      const strokeU32 = packPremultipliedRgbaU32(rgb, alpha);
      const sw = pv.selected ? 2.5 : 1.5;
      drawRank += 1;
      for (let i = 0; i < pv.points.length - 1; i += 1) {
        const a = pv.points[i];
        const c = pv.points[i + 1];
        const base = segCursor * SEG_STRIDE_FLOATS;
        segF32[base] = a.x;
        segF32[base + 1] = a.y;
        segF32[base + 2] = c.x;
        segF32[base + 3] = c.y;
        segU32[base + 4] = strokeU32;
        segF32[base + 5] = sw;
        segF32[base + 6] = pv.selected ? 0 : 4;
        segF32[base + 7] = pv.selected ? 0 : 4;
        segF32[base + 8] = 0;
        segU32[base + 9] = 0;
        segU32[base + 10] = drawRank;
        segU32[base + 11] = 0;
        segCursor += 1;
      }
      if (pv.selected) {
        for (const pt of pv.points) {
          const base = cirCursor * CIRCLE_STRIDE_FLOATS;
          cirF32[base] = pt.x;
          cirF32[base + 1] = pt.y;
          cirF32[base + 2] = pt.occluded ? 5.5 : 4.2;
          cirF32[base + 3] = 1.5;
          cirU32[base + 4] = packPremultipliedRgbaU32(pt.occluded ? occludedFillRgb : rgb, 0.82);
          cirU32[base + 5] = strokeU32;
          cirF32[base + 6] = 0;
          cirU32[base + 7] = 0;
          cirU32[base + 8] = drawRank;
          cirU32[base + 9] = 0;
          cirF32[base + 10] = 0;
          cirF32[base + 11] = 0;
          cirCursor += 1;
        }
      }
    }

    for (const { entry, template } of activeEntries) {
      const pickId = pickIdToAnnotationId.length;
      pickIdToAnnotationId.push(entry.id);
      drawRank += 1;

      const rgb = parseCssColorToRgbBytes(entry.color);
      const sw = strokeWidthFor(entry.selected, visual);
      const fa = fillAlpha(entry.selected, visual);
      const strokeU32 = packPremultipliedRgbaU32(rgb, 1);
      const fillU32 = packPremultipliedRgbaU32(rgb, fa);
      const dashOn = entry.dashed ? 6 : 0;
      const dashOff = entry.dashed ? 4 : 0;

      if (template.kind === "obb" && template.obbBase) {
        const base = obbCursor * OBB_STRIDE_FLOATS;
        obbF32[base] = template.obbBase[0];
        obbF32[base + 1] = template.obbBase[1];
        obbF32[base + 2] = template.obbBase[2];
        obbF32[base + 3] = template.obbBase[3];
        obbF32[base + 4] = template.obbBase[4];
        obbF32[base + 5] = sw;
        obbU32[base + 6] = fillU32;
        obbU32[base + 7] = strokeU32;
        obbF32[base + 8] = dashOn;
        obbF32[base + 9] = dashOff;
        obbU32[base + 10] = pickId;
        obbU32[base + 11] = drawRank;
        obbCursor += 1;
      } else if (template.kind === "polygon") {
        const coords = template.triCoords;
        for (let t = 0; t + 1 < coords.length; t += 2) {
          const base = triCursor * TRI_VERTEX_STRIDE_FLOATS;
          triF32[base] = coords[t];
          triF32[base + 1] = coords[t + 1];
          triU32[base + 2] = fillU32;
          triU32[base + 3] = pickId;
          triU32[base + 4] = drawRank;
          triU32[base + 5] = 0;
          triF32[base + 6] = 0;
          triF32[base + 7] = 0;
          triCursor += 1;
        }
        const segs = template.ringSegments;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = segs[s];
          segF32[base + 1] = segs[s + 1];
          segF32[base + 2] = segs[s + 2];
          segF32[base + 3] = segs[s + 3];
          segU32[base + 4] = strokeU32;
          segF32[base + 5] = sw;
          segF32[base + 6] = dashOn;
          segF32[base + 7] = dashOff;
          segF32[base + 8] = Math.max(sw * 0.5, 2);
          segU32[base + 9] = pickId;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
      } else if (template.kind === "polyline") {
        const segs = template.ringSegments;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = segs[s];
          segF32[base + 1] = segs[s + 1];
          segF32[base + 2] = segs[s + 2];
          segF32[base + 3] = segs[s + 3];
          segU32[base + 4] = strokeU32;
          segF32[base + 5] = sw;
          segF32[base + 6] = dashOn;
          segF32[base + 7] = dashOff;
          segF32[base + 8] = 5;
          segU32[base + 9] = pickId;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
      } else if (template.kind === "keypoint" && template.keypoints) {
        const kps = template.keypoints;
        for (const [from, to] of edges) {
          const a = kps[from];
          const c = kps[to];
          if (!a || !c || a.v === 0 || c.v === 0) continue;
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = a.x;
          segF32[base + 1] = a.y;
          segF32[base + 2] = c.x;
          segF32[base + 3] = c.y;
          segU32[base + 4] = packPremultipliedRgbaU32(rgb, a.v === 1 || c.v === 1 ? 0.6 : 1);
          segF32[base + 5] = sw;
          segF32[base + 6] = 0;
          segF32[base + 7] = 0;
          segF32[base + 8] = 0;
          segU32[base + 9] = 0;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
        for (let k = 0; k < kps.length; k += 1) {
          const p = kps[k];
          const nodeRgb = parseCssColorToRgbBytes(keypointColorByIndex(k, keypointSchema));
          const base = cirCursor * CIRCLE_STRIDE_FLOATS;
          cirF32[base] = p.x;
          cirF32[base + 1] = p.y;
          cirF32[base + 2] = p.v === 0 ? 2.4 : entry.selected ? 5 : 4;
          cirF32[base + 3] = p.v === 0 ? 0 : 1.5;
          cirU32[base + 4] =
            p.v === 0
              ? packPremultipliedRgbaU32(nodeRgb, 0.25)
              : p.v === 2
                ? packPremultipliedRgbaU32(nodeRgb, 1)
                : packPremultipliedRgbaU32([255, 255, 255], 1);
          cirU32[base + 5] = p.v === 0 ? 0 : packPremultipliedRgbaU32(nodeRgb, 1);
          cirF32[base + 6] = p.v === 0 ? 0 : 8.5;
          cirU32[base + 7] = p.v === 0 ? 0 : pickId;
          cirU32[base + 8] = drawRank;
          cirU32[base + 9] = 0;
          cirF32[base + 10] = 0;
          cirF32[base + 11] = 0;
          cirCursor += 1;
        }
      }

      nextHits.push({
        annotationId: entry.id,
        pickId,
        drawRank,
        boundsNorm: template.boundsNorm,
        template,
        strokeHalfWorld: Math.max(sw * 0.5, 5) / minImgDim,
      });
    }

    const appendGhost = (g: VideoGhostView, opacity: number, dashA: number, dashB: number) => {
      drawRank += 1;
      const rgb = parseCssColorToRgbBytes(g.color);
      const sw = strokeWidthFor(false, visual);
      if (g.points && g.points.length >= 2) {
        const total = g.points.length;
        const count = g.open ? total - 1 : Math.min(total, MAX_POLYGON_OUTLINE_VERTICES);
        const step = g.open ? 1 : total / count;
        for (let i = 0; i < count; i += 1) {
          const a = g.points[Math.floor(i * step)];
          const c = g.points[i + 1 < count || g.open ? Math.floor((i + 1) * step) : 0];
          const base = segCursor * SEG_STRIDE_FLOATS;
          segF32[base] = a[0];
          segF32[base + 1] = a[1];
          segF32[base + 2] = c[0];
          segF32[base + 3] = c[1];
          segU32[base + 4] = packPremultipliedRgbaU32(rgb, opacity);
          segF32[base + 5] = sw;
          segF32[base + 6] = dashA;
          segF32[base + 7] = dashB;
          segF32[base + 8] = 0;
          segU32[base + 9] = 0;
          segU32[base + 10] = drawRank;
          segU32[base + 11] = 0;
          segCursor += 1;
        }
      } else {
        const base = obbCursor * OBB_STRIDE_FLOATS;
        obbF32[base] = g.geom.x + g.geom.w * 0.5;
        obbF32[base + 1] = g.geom.y + g.geom.h * 0.5;
        obbF32[base + 2] = g.geom.w;
        obbF32[base + 3] = g.geom.h;
        obbF32[base + 4] = 0;
        obbF32[base + 5] = sw;
        obbU32[base + 6] = packPremultipliedRgbaU32(rgb, 0.05 * opacity);
        obbU32[base + 7] = packPremultipliedRgbaU32(rgb, opacity);
        obbF32[base + 8] = dashA;
        obbF32[base + 9] = dashB;
        obbU32[base + 10] = 0;
        obbU32[base + 11] = drawRank;
        obbCursor += 1;
      }
    };

    if (ghost) appendGhost(ghost, 0.6, 6, 4);
    for (const cg of carryOverGhosts) appendGhost(cg, 0.34, 3, 5);

    this.hitEntries = nextHits;
    this.revisionCounter += 1;
    this.lastResult = {
      obbData: this.obbBuf.slice(0, Math.max(1, obbCursor) * OBB_STRIDE_FLOATS * 4),
      obbCount: obbCursor,
      triData: this.triBuf.slice(0, Math.max(1, triCursor) * TRI_VERTEX_STRIDE_FLOATS * 4),
      triVertexCount: triCursor,
      segData: this.segBuf.slice(0, Math.max(1, segCursor) * SEG_STRIDE_FLOATS * 4),
      segCount: segCursor,
      circleData: this.circleBuf.slice(0, Math.max(1, cirCursor) * CIRCLE_STRIDE_FLOATS * 4),
      circleCount: cirCursor,
      maxDrawRank: drawRank,
      shapeCount: activeEntries.length,
      recompiledShapeCount: recompiled,
      reusedShapeCount: reused,
      pickIdToAnnotationId,
      candidateLabels: [],
      revision: this.revisionCounter,
    };
    return this.lastResult;
  }

  pickExactAtNormalizedPoint(
    normX: number,
    normY: number,
    imgW: number,
    imgH: number,
    scale: number,
  ): { annotationId: string; pickId: number; drawRank: number } | null {
    if (imgW <= 0 || imgH <= 0 || scale <= 0) return null;
    const hitMarginX = 9 / (imgW * scale);
    const hitMarginY = 9 / (imgH * scale);

    for (let i = this.hitEntries.length - 1; i >= 0; i -= 1) {
      const entry = this.hitEntries[i];
      const [minX, minY, maxX, maxY] = entry.boundsNorm;
      if (
        normX < minX - hitMarginX ||
        normX > maxX + hitMarginX ||
        normY < minY - hitMarginY ||
        normY > maxY + hitMarginY
      ) {
        continue;
      }

      const { template } = entry;
      if (template.kind === "obb" && template.obbBase) {
        const [cx, cy, w, h, angleRad] = template.obbBase;
        const dxPx = (normX - cx) * imgW * scale;
        const dyPx = (normY - cy) * imgH * scale;
        const cos = Math.cos(-angleRad);
        const sin = Math.sin(-angleRad);
        const lx = dxPx * cos - dyPx * sin;
        const ly = dxPx * sin + dyPx * cos;
        const hwPx = w * imgW * scale * 0.5 + 1.5;
        const hhPx = h * imgH * scale * 0.5 + 1.5;
        if (Math.abs(lx) <= hwPx && Math.abs(ly) <= hhPx) {
          return {
            annotationId: entry.annotationId,
            pickId: entry.pickId,
            drawRank: entry.drawRank,
          };
        }
      } else if (template.kind === "polygon") {
        if (pointInTriangulatedCoords(normX, normY, template.triCoords)) {
          return {
            annotationId: entry.annotationId,
            pickId: entry.pickId,
            drawRank: entry.drawRank,
          };
        }
        const segs = template.ringSegments;
        const px = normX * imgW * scale;
        const py = normY * imgH * scale;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const d2 = distanceToSegmentSq(
            px,
            py,
            segs[s] * imgW * scale,
            segs[s + 1] * imgH * scale,
            segs[s + 2] * imgW * scale,
            segs[s + 3] * imgH * scale,
          );
          if (d2 <= 9) {
            return {
              annotationId: entry.annotationId,
              pickId: entry.pickId,
              drawRank: entry.drawRank,
            };
          }
        }
      } else if (template.kind === "polyline") {
        const segs = template.ringSegments;
        const px = normX * imgW * scale;
        const py = normY * imgH * scale;
        for (let s = 0; s + 3 < segs.length; s += 4) {
          const d2 = distanceToSegmentSq(
            px,
            py,
            segs[s] * imgW * scale,
            segs[s + 1] * imgH * scale,
            segs[s + 2] * imgW * scale,
            segs[s + 3] * imgH * scale,
          );
          if (d2 <= 25) {
            return {
              annotationId: entry.annotationId,
              pickId: entry.pickId,
              drawRank: entry.drawRank,
            };
          }
        }
      } else if (template.kind === "keypoint" && template.keypoints) {
        const px = normX * imgW * scale;
        const py = normY * imgH * scale;
        for (const kp of template.keypoints) {
          if (kp.v === 0) continue;
          const dx = px - kp.x * imgW * scale;
          const dy = py - kp.y * imgH * scale;
          if (dx * dx + dy * dy <= 72.25) {
            return {
              annotationId: entry.annotationId,
              pickId: entry.pickId,
              drawRank: entry.drawRank,
            };
          }
        }
        for (const [from, to] of this.keypointEdges) {
          const a = template.keypoints[from];
          const c = template.keypoints[to];
          if (!a || !c || a.v === 0 || c.v === 0) continue;
          const d2 = distanceToSegmentSq(
            px,
            py,
            a.x * imgW * scale,
            a.y * imgH * scale,
            c.x * imgW * scale,
            c.y * imgH * scale,
          );
          if (d2 <= 25) {
            return {
              annotationId: entry.annotationId,
              pickId: entry.pickId,
              drawRank: entry.drawRank,
            };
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
  if (candidates.length === 0 || canvasWidth <= 0 || canvasHeight <= 0) return [];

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

  const stride = candidates.length > 1024 ? Math.max(1, Math.floor(candidates.length / 1024)) : 1;
  for (let i = candidates.length - 1; i >= 0; i -= stride) {
    if (selected.length >= maxLabels) break;
    const item = candidates[i];
    if (item.id === hoveredId) continue;
    const sx = item.anchorXNorm * imgW * scale + panX;
    const sy = item.anchorYNorm * imgH * scale + panY;
    if (sx < -80 || sy < -24 || sx > canvasWidth + 40 || sy > canvasHeight + 24) continue;
    const gx = Math.floor(sx / cellW);
    const gy = Math.floor(sy / cellH);
    const cellKey = gy * cols + gx;
    if (occupied.has(cellKey)) continue;
    occupied.add(cellKey);
    selected.push(item);
  }

  return selected;
}
