import * as THREE from "three";

import type { AIBox, Annotation, SensorCalibration } from "@/types";
import type { ObjectColorModeState } from "../../state/objectColorModeStore";
import {
  DEFAULT_ANNOTATION_VISUAL,
  type AnnotationVisualConfig,
} from "../../stage/annotationVisual";
import type { MaskCompareRenderableTile } from "../../stage/shared/maskCompareTileStore";
import type { SparseMaskRenderableTile } from "../../stage/shared/sparseMaskTileStore";
import type { MediaEnhanceFullParams } from "../../stage/shared/mediaImageEnhancer";
import { BOX_EDGES } from "../../stages/three-d/geometry/projection";
import {
  boxAxisWorldDir,
  boxLocalClipPlanes,
  psrToCorners,
} from "../../stages/three-d/geometry/box3d";
import {
  computeTriViewOverviewBox,
  type DecodedPointCloudFrame,
} from "../../stages/three-d/geometry/pointcloudFrame";
import {
  frameOrtho,
  VIEW_AXES,
  type Psr,
  type TriView,
} from "../../stages/three-d/geometry/triview";
import type { PointCloudViewState, SceneBox } from "../../stages/three-d/PointCloudScene";
import type { TriViewClientLayout } from "../../stages/three-d/PointCloudTriViewPass";
import {
  packBitBytesToU32Words,
  packCompareCodesToU32Words,
  readPackedCompareCodeOracle,
  readPackedMaskBitOracle,
} from "../maskBitTileShader";
import { pointInOuterRingsEvenOdd } from "../vectorPacker";
import type { GpuViewportTransform } from "../schemas";

export const VISUAL_ORACLE_FIXTURE_VERSION = "u0-v1" as const;
export const VISUAL_ORACLE_REFERENCE_VERSION = "cpu-konva-webgl2-v1" as const;
export const VISUAL_ORACLE_SEED = 0x51a7f3c9;
export const VISUAL_ORACLE_DPR = 1 as const;
export const VISUAL_ORACLE_COLOR_SPACE = "srgb" as const;
export const VISUAL_ORACLE_NEAR_PLANE_Z = 0.1;

export const VISUAL_ORACLE_SCENARIO_IDS = [
  "even-odd-hole-self-intersect",
  "thin-dashed-rotated",
  "bitmask-overlap-stripes",
  "clahe-4k-vector-mix",
  "3d-multicam-projection",
  "3d-main-and-triview",
] as const;

export type VisualOracleScenarioId = (typeof VISUAL_ORACLE_SCENARIO_IDS)[number];

export const VISUAL_ORACLE_FAULTS = ["hole", "dash", "mask-bit", "clip-3d"] as const;
export type VisualOracleFault = (typeof VISUAL_ORACLE_FAULTS)[number];

export interface VisualOracleMetadata {
  readonly fixtureVersion: typeof VISUAL_ORACLE_FIXTURE_VERSION;
  readonly referenceVersion: typeof VISUAL_ORACLE_REFERENCE_VERSION;
  readonly seed: number;
  readonly dpr: typeof VISUAL_ORACLE_DPR;
  readonly colorSpace: typeof VISUAL_ORACLE_COLOR_SPACE;
  readonly nearPlaneZ: number;
}

export function getVisualOracleMetadata(): VisualOracleMetadata {
  return {
    fixtureVersion: VISUAL_ORACLE_FIXTURE_VERSION,
    referenceVersion: VISUAL_ORACLE_REFERENCE_VERSION,
    seed: VISUAL_ORACLE_SEED,
    dpr: VISUAL_ORACLE_DPR,
    colorSpace: VISUAL_ORACLE_COLOR_SPACE,
    nearPlaneZ: VISUAL_ORACLE_NEAR_PLANE_Z,
  };
}

export function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ORACLE_OBJECT_COLOR_STATE: ObjectColorModeState = {
  mode: "class",
  seed: 0,
};

const ORACLE_BASE_VISUAL: AnnotationVisualConfig = {
  ...DEFAULT_ANNOTATION_VISUAL,
  strokeWidth: 2,
  fillOpacity: 0.45,
  fillOpacitySelected: 0.55,
  labelVisibility: "none",
};

export interface EvenOddHoleFixture {
  readonly scenarioId: "even-odd-hole-self-intersect";
  readonly viewport: GpuViewportTransform;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly visual: AnnotationVisualConfig;
  readonly objectColorState: ObjectColorModeState;
  readonly annotations: readonly Annotation[];
  readonly holeOuterRing: readonly (readonly [number, number])[];
  readonly holeInnerRing: readonly (readonly [number, number])[];
  readonly underlayBox: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
}

export function buildEvenOddHoleFixture(fault?: VisualOracleFault): EvenOddHoleFixture {
  const width = 512;
  const height = 512;
  const holeOuterRing: [number, number][] = [
    [0.12, 0.12],
    [0.88, 0.12],
    [0.88, 0.88],
    [0.12, 0.88],
  ];
  const holeInnerRing: [number, number][] = [
    [0.3, 0.3],
    [0.7, 0.3],
    [0.7, 0.7],
    [0.3, 0.7],
  ];
  const underlayBox = { x: 0.42, y: 0.42, w: 0.16, h: 0.16 };
  const nestedOuter: [number, number][] = [
    [0.06, 0.06],
    [0.24, 0.06],
    [0.24, 0.24],
    [0.06, 0.24],
  ];
  const nestedHole: [number, number][] = [
    [0.11, 0.11],
    [0.19, 0.11],
    [0.19, 0.19],
    [0.11, 0.19],
  ];
  const annotations: Annotation[] = [
    {
      id: "oracle-hole-underlay",
      cls: "car",
      source: "manual",
      conf: 1,
      x: underlayBox.x,
      y: underlayBox.y,
      w: underlayBox.w,
      h: underlayBox.h,
      z_order: 1,
    },
    {
      id: "oracle-holed-poly",
      cls: "building",
      source: "manual",
      conf: 1,
      x: 0.12,
      y: 0.12,
      w: 0.76,
      h: 0.76,
      z_order: 2,
      polygon: holeOuterRing,
      holes: fault === "hole" ? undefined : [holeInnerRing],
    },
    {
      id: "oracle-nested-ring",
      cls: "pedestrian",
      source: "manual",
      conf: 1,
      x: 0.06,
      y: 0.06,
      w: 0.18,
      h: 0.18,
      z_order: 3,
      multiPolygon: [
        {
          points: nestedOuter,
          holes: fault === "hole" ? undefined : [nestedHole],
        },
      ],
    },
    {
      id: "oracle-self-intersect-polyline",
      cls: "lane",
      source: "manual",
      conf: 1,
      x: 0.08,
      y: 0.14,
      w: 0.84,
      h: 0.72,
      z_order: 4,
      polyline: [
        [0.08, 0.86],
        [0.92, 0.14],
        [0.92, 0.86],
        [0.08, 0.14],
        [0.5, 0.92],
        [0.5, 0.08],
      ],
    },
  ];
  return {
    scenarioId: "even-odd-hole-self-intersect",
    viewport: {
      canvasWidth: width,
      canvasHeight: height,
      dpr: VISUAL_ORACLE_DPR,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    imageWidth: width,
    imageHeight: height,
    visual: ORACLE_BASE_VISUAL,
    objectColorState: ORACLE_OBJECT_COLOR_STATE,
    annotations,
    holeOuterRing,
    holeInnerRing,
    underlayBox,
  };
}

export interface EvenOddCpuProbeReference {
  readonly holeClearSamples: readonly (readonly [number, number])[];
  readonly ringFillSamples: readonly (readonly [number, number])[];
  readonly underlaySamples: readonly (readonly [number, number])[];
  readonly totalHoleOnlyPixels: number;
  readonly totalRingFillPixels: number;
}

export function evaluateEvenOddHoleCpuReference(
  fixture: EvenOddHoleFixture,
): EvenOddCpuProbeReference {
  const { imageWidth: w, imageHeight: h, holeOuterRing, holeInnerRing, underlayBox } = fixture;
  const rings = [{ points: holeOuterRing, holes: [holeInnerRing] }];
  const holeClearSamples: [number, number][] = [];
  const ringFillSamples: [number, number][] = [];
  const underlaySamples: [number, number][] = [];
  let totalHoleOnlyPixels = 0;
  let totalRingFillPixels = 0;
  const insetPx = 8;

  for (let y = 0; y < h; y += 1) {
    const ny = (y + 0.5) / h;
    for (let x = 0; x < w; x += 1) {
      const nx = (x + 0.5) / w;
      const inOuterBox = nx > 0.12 && nx < 0.88 && ny > 0.12 && ny < 0.88;
      if (!inOuterBox) continue;
      const inEvenOdd = pointInOuterRingsEvenOdd(nx, ny, rings);
      const inHole = nx > 0.3 && nx < 0.7 && ny > 0.3 && ny < 0.7;
      const inUnderlay =
        nx > underlayBox.x &&
        nx < underlayBox.x + underlayBox.w &&
        ny > underlayBox.y &&
        ny < underlayBox.y + underlayBox.h;
      if (inEvenOdd) {
        totalRingFillPixels += 1;
      } else if (inHole && !inUnderlay) {
        totalHoleOnlyPixels += 1;
      }
    }
  }

  for (const [px, py] of [
    [0.35, 0.35],
    [0.65, 0.35],
    [0.35, 0.65],
    [0.65, 0.65],
    [0.36, 0.5],
    [0.64, 0.5],
  ] as const) {
    const x = Math.round(px * w);
    const y = Math.round(py * h);
    if (x >= insetPx && y >= insetPx) holeClearSamples.push([x, y]);
  }

  for (const [px, py] of [
    [0.2, 0.5],
    [0.8, 0.5],
    [0.5, 0.2],
    [0.5, 0.8],
    [0.78, 0.22],
    [0.22, 0.78],
  ] as const) {
    ringFillSamples.push([Math.round(px * w), Math.round(py * h)]);
  }

  for (const [px, py] of [
    [0.46, 0.46],
    [0.54, 0.46],
    [0.46, 0.54],
    [0.54, 0.54],
  ] as const) {
    underlaySamples.push([Math.round(px * w), Math.round(py * h)]);
  }

  return {
    holeClearSamples,
    ringFillSamples,
    underlaySamples,
    totalHoleOnlyPixels,
    totalRingFillPixels,
  };
}

export interface ThinDashedRotatedFixture {
  readonly scenarioId: "thin-dashed-rotated";
  readonly viewport: GpuViewportTransform;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly visual: AnnotationVisualConfig;
  readonly objectColorState: ObjectColorModeState;
  readonly aiBoxes: readonly AIBox[];
  readonly annotations: readonly Annotation[];
}

export function buildThinDashedRotatedFixture(fault?: VisualOracleFault): ThinDashedRotatedFixture {
  const width = 512;
  const height = 512;
  const dashBroken = fault === "dash";
  const visual: AnnotationVisualConfig = {
    ...DEFAULT_ANNOTATION_VISUAL,
    strokeWidth: 1,
    fillOpacity: 0.16,
    fillOpacitySelected: 0.22,
    labelVisibility: "none",
  };
  const aiBoxes: AIBox[] = [
    {
      id: "oracle-ai-dash-box-1",
      cls: "car",
      x: 0.08,
      y: 0.08,
      w: 0.34,
      h: 0.18,
      conf: 0.94,
    },
    {
      id: "oracle-ai-dash-rot-1",
      cls: "truck",
      x: 0.52,
      y: 0.08,
      w: 0.34,
      h: 0.22,
      conf: 0.88,
      geometry: {
        type: "rotated_bbox",
        cx: 0.69,
        cy: 0.21,
        w: 0.32,
        h: 0.14,
        angle: 23,
      },
    },
  ];
  const annotations: Annotation[] = [
    {
      id: "oracle-rot-box-1",
      cls: "cyclist",
      source: "manual",
      conf: 1,
      x: 0.12,
      y: 0.42,
      w: 0.28,
      h: 0.16,
      z_order: 1,
      occluded: !dashBroken,
      geometry: {
        type: "rotated_bbox",
        cx: 0.26,
        cy: 0.52,
        w: 0.3,
        h: 0.12,
        angle: -34,
      },
    },
    {
      id: "oracle-rot-box-2",
      cls: "pedestrian",
      source: "manual",
      conf: 1,
      x: 0.56,
      y: 0.44,
      w: 0.26,
      h: 0.26,
      z_order: 2,
      geometry: {
        type: "rotated_bbox",
        cx: 0.72,
        cy: 0.58,
        w: 0.26,
        h: 0.14,
        angle: 61,
      },
    },
    {
      id: "oracle-thin-dash-h",
      cls: "lane",
      source: "manual",
      conf: 1,
      x: 0.06,
      y: 0.78,
      w: 0.88,
      h: 0.02,
      z_order: 3,
      occluded: !dashBroken,
      polyline: [
        [dashBroken ? 0.068 : 0.06, 0.78],
        [0.94, 0.78],
      ],
    },
    {
      id: "oracle-thin-dash-diag",
      cls: "lane",
      source: "manual",
      conf: 1,
      x: 0.08,
      y: 0.3,
      w: 0.84,
      h: 0.6,
      z_order: 4,
      occluded: !dashBroken,
      polyline: [
        [0.08, 0.9],
        [0.48, 0.34],
        [0.92, 0.88],
      ],
    },
    {
      id: "oracle-thin-dash-v",
      cls: "sign",
      source: "manual",
      conf: 1,
      x: 0.46,
      y: 0.06,
      w: 0.02,
      h: 0.88,
      z_order: 5,
      occluded: !dashBroken,
      polyline: [
        [0.46, 0.06],
        [0.46, 0.94],
      ],
    },
  ];
  const effectiveAiBoxes = dashBroken ? [] : aiBoxes;
  const effectiveAnnotations: Annotation[] = dashBroken
    ? [
        ...aiBoxes.map((box, index) => ({
          ...box,
          source: "manual" as const,
          z_order: index + 10,
          occluded: false,
        })),
        ...annotations,
      ]
    : annotations;
  return {
    scenarioId: "thin-dashed-rotated",
    viewport: {
      canvasWidth: width,
      canvasHeight: height,
      dpr: VISUAL_ORACLE_DPR,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    imageWidth: width,
    imageHeight: height,
    visual,
    objectColorState: ORACLE_OBJECT_COLOR_STATE,
    aiBoxes: effectiveAiBoxes,
    annotations: effectiveAnnotations,
  };
}

export interface BitmaskOverlapStripesFixture {
  readonly scenarioId: "bitmask-overlap-stripes";
  readonly viewport: GpuViewportTransform;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly visual: AnnotationVisualConfig;
  readonly objectColorState: ObjectColorModeState;
  readonly tiledEditorTiles: readonly SparseMaskRenderableTile[];
  readonly tiledEditorColor: readonly [number, number, number];
  readonly tiledEditorOpacity: number;
  readonly compareTiles: readonly MaskCompareRenderableTile[];
}

function buildBitPackedTile(
  key: string,
  x: number,
  y: number,
  width: number,
  height: number,
  predicate: (lx: number, ly: number) => boolean,
  shiftBits = 0,
): SparseMaskRenderableTile {
  const pixelCount = width * height;
  const alpha = new Uint8Array(pixelCount);
  const packedBits = new Uint8Array(Math.ceil(pixelCount / 8));
  for (let ly = 0; ly < height; ly += 1) {
    for (let lx = 0; lx < width; lx += 1) {
      if (!predicate(lx, ly)) continue;
      const idx = ly * width + lx;
      const shiftedIdx = (idx + shiftBits) % pixelCount;
      alpha[shiftedIdx] = 255;
      packedBits[shiftedIdx >> 3] |= 1 << (shiftedIdx & 7);
    }
  }
  return {
    key,
    tileX: 0,
    tileY: 0,
    x,
    y,
    width,
    height,
    revision: 1,
    dirty: false,
    alpha,
    packedBits,
  };
}

export function buildBitmaskOverlapStripesFixture(
  fault?: VisualOracleFault,
): BitmaskOverlapStripesFixture {
  const width = 512;
  const height = 512;
  const bitShift = fault === "mask-bit" ? 3 : 0;
  const tileA = buildBitPackedTile(
    "oracle-mask-a",
    36,
    40,
    197,
    173,
    (lx, ly) => {
      const dx = lx - 98;
      const dy = ly - 86;
      const inRing = dx * dx + dy * dy <= 76 * 76 && dx * dx + dy * dy >= 24 * 24;
      const stripe = (lx + ly) % 12 < 6;
      return inRing || (lx >= 12 && lx < 184 && ly >= 140 && ly < 168 && stripe);
    },
    bitShift,
  );
  const tileB = buildBitPackedTile(
    "oracle-mask-b",
    132,
    108,
    211,
    189,
    (lx, ly) => {
      const inChecker = ((lx >> 3) + (ly >> 3)) % 2 === 0;
      const inBorder = lx < 10 || ly < 10 || lx >= 201 || ly >= 179;
      return inBorder || (lx >= 24 && lx < 186 && ly >= 24 && ly < 164 && inChecker);
    },
    0,
  );
  const tileC = buildBitPackedTile(
    "oracle-mask-c",
    76,
    244,
    229,
    181,
    (lx, ly) => {
      const band = Math.abs(lx - ly) <= 22 || Math.abs(lx + ly - 220) <= 18;
      return band && lx >= 8 && ly >= 8 && lx < 221 && ly < 173;
    },
    0,
  );

  const cmpW = 192;
  const cmpH = 192;
  const codes = new Uint8Array(cmpW * cmpH);
  for (let y = 0; y < cmpH; y += 1) {
    for (let x = 0; x < cmpW; x += 1) {
      const inLeft = (x - 72) ** 2 + (y - 96) ** 2 <= 58 ** 2;
      const inRight = (x - 120) ** 2 + (y - 96) ** 2 <= 58 ** 2;
      const idx = y * cmpW + x;
      const dstIdx = fault === "mask-bit" ? (idx + 5) % codes.length : idx;
      if (inLeft && inRight) codes[dstIdx] = 3;
      else if (inLeft) codes[dstIdx] = 1;
      else if (inRight) codes[dstIdx] = 2;
    }
  }
  const compareTiles: MaskCompareRenderableTile[] = [
    {
      key: "oracle-compare-stripes",
      x: 288,
      y: 288,
      width: cmpW,
      height: cmpH,
      rasterWidth: cmpW,
      rasterHeight: cmpH,
      sampleStep: 1,
      codes,
    },
  ];
  return {
    scenarioId: "bitmask-overlap-stripes",
    viewport: {
      canvasWidth: width,
      canvasHeight: height,
      dpr: VISUAL_ORACLE_DPR,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    imageWidth: width,
    imageHeight: height,
    visual: ORACLE_BASE_VISUAL,
    objectColorState: ORACLE_OBJECT_COLOR_STATE,
    tiledEditorTiles: [tileA, tileB, tileC],
    tiledEditorColor: [56, 189, 248],
    tiledEditorOpacity: 0.42,
    compareTiles,
  };
}

function blendPremultSrcOver(
  dstR: number,
  dstG: number,
  dstB: number,
  dstA: number,
  srcR: number,
  srcG: number,
  srcB: number,
  srcA: number,
): readonly [number, number, number, number] {
  const inv = 1 - srcA;
  return [srcR + dstR * inv, srcG + dstG * inv, srcB + dstB * inv, srcA + dstA * inv];
}

export function renderBitmaskOverlapCpuReference(
  fixture: BitmaskOverlapStripesFixture,
): Uint8ClampedArray {
  const width = fixture.imageWidth;
  const height = fixture.imageHeight;
  const accum = new Float32Array(width * height * 4);
  const [er, eg, eb] = fixture.tiledEditorColor;
  const ea = fixture.tiledEditorOpacity;
  const editorPremultR = Math.round(er * ea) / 255;
  const editorPremultG = Math.round(eg * ea) / 255;
  const editorPremultB = Math.round(eb * ea) / 255;
  const editorPremultA = Math.round(255 * ea) / 255;

  for (const tile of fixture.compareTiles) {
    const words = packCompareCodesToU32Words(tile.codes);
    const x0 = Math.max(0, Math.floor(tile.x));
    const y0 = Math.max(0, Math.floor(tile.y));
    const x1 = Math.min(width, Math.ceil(tile.x + tile.width));
    const y1 = Math.min(height, Math.ceil(tile.y + tile.height));
    for (let py = y0; py < y1; py += 1) {
      const ry = Math.max(
        0,
        Math.min(
          tile.rasterHeight - 1,
          Math.floor(((py + 0.5 - tile.y) / tile.height) * tile.rasterHeight),
        ),
      );
      for (let px = x0; px < x1; px += 1) {
        const rx = Math.max(
          0,
          Math.min(
            tile.rasterWidth - 1,
            Math.floor(((px + 0.5 - tile.x) / tile.width) * tile.rasterWidth),
          ),
        );
        const code = readPackedCompareCodeOracle(words, 0, ry * tile.rasterWidth + rx);
        if (code === 0) continue;
        const alpha = 0.72;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        if (code === 1) {
          sr = (217 / 255) * alpha;
          sg = (70 / 255) * alpha;
          sb = (239 / 255) * alpha;
        } else if (code === 2) {
          sr = (6 / 255) * alpha;
          sg = (182 / 255) * alpha;
          sb = (212 / 255) * alpha;
        } else {
          const stripePhase = (px + py) & 7;
          const boost = stripePhase < 4 ? 1.05 : 0.88;
          sr = Math.min(1, (245 / 255) * boost) * alpha;
          sg = Math.min(1, (158 / 255) * boost) * alpha;
          sb = Math.min(1, (11 / 255) * boost) * alpha;
        }
        const off = (py * width + px) * 4;
        const [nr, ng, nb, na] = blendPremultSrcOver(
          accum[off],
          accum[off + 1],
          accum[off + 2],
          accum[off + 3],
          sr,
          sg,
          sb,
          alpha,
        );
        accum[off] = nr;
        accum[off + 1] = ng;
        accum[off + 2] = nb;
        accum[off + 3] = na;
      }
    }
  }

  for (const tile of fixture.tiledEditorTiles) {
    const pixelCount = tile.width * tile.height;
    const words = packBitBytesToU32Words(tile.packedBits!, pixelCount);
    const x0 = Math.max(0, Math.floor(tile.x));
    const y0 = Math.max(0, Math.floor(tile.y));
    const x1 = Math.min(width, Math.ceil(tile.x + tile.width));
    const y1 = Math.min(height, Math.ceil(tile.y + tile.height));
    for (let py = y0; py < y1; py += 1) {
      const ry = Math.max(0, Math.min(tile.height - 1, Math.floor(py + 0.5 - tile.y)));
      for (let px = x0; px < x1; px += 1) {
        const rx = Math.max(0, Math.min(tile.width - 1, Math.floor(px + 0.5 - tile.x)));
        const bit = readPackedMaskBitOracle(words, 0, ry * tile.width + rx);
        if (!bit) continue;
        const off = (py * width + px) * 4;
        const [nr, ng, nb, na] = blendPremultSrcOver(
          accum[off],
          accum[off + 1],
          accum[off + 2],
          accum[off + 3],
          editorPremultR,
          editorPremultG,
          editorPremultB,
          editorPremultA,
        );
        accum[off] = nr;
        accum[off + 1] = ng;
        accum[off + 2] = nb;
        accum[off + 3] = na;
      }
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    const a = Math.max(0, Math.min(1, accum[i + 3]));
    const aByte = Math.round(a * 255);
    if (aByte === 0) continue;
    out[i] = Math.min(255, Math.round((accum[i] / a) * 255));
    out[i + 1] = Math.min(255, Math.round((accum[i + 1] / a) * 255));
    out[i + 2] = Math.min(255, Math.round((accum[i + 2] / a) * 255));
    out[i + 3] = aByte;
  }
  return out;
}

export interface Clahe4kVectorMixFixture {
  readonly scenarioId: "clahe-4k-vector-mix";
  readonly viewport: GpuViewportTransform;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly tileCols: number;
  readonly tileRows: number;
  readonly enhanceParams: MediaEnhanceFullParams;
  readonly visual: AnnotationVisualConfig;
  readonly objectColorState: ObjectColorModeState;
  readonly annotations: readonly Annotation[];
}

export function fillClahe4kTileRgba(
  out: Uint8ClampedArray,
  tileX: number,
  tileY: number,
  tileW: number,
  tileH: number,
  fullW: number,
  fullH: number,
): void {
  const invW = 1 / Math.max(1, fullW - 1);
  const invH = 1 / Math.max(1, fullH - 1);
  const sinX = new Float32Array(tileW);
  const isRightHalf = new Uint8Array(tileW);
  const quadX = new Uint8Array(tileW);
  for (let x = 0; x < tileW; x += 1) {
    const gx = tileX + x;
    const nx = gx * invW;
    sinX[x] = Math.sin(nx * Math.PI * 10) * 18;
    isRightHalf[x] = nx >= 0.5 ? 1 : 0;
    quadX[x] = (gx >> 7) & 1;
  }
  for (let y = 0; y < tileH; y += 1) {
    const gy = tileY + y;
    const ny = gy * invH;
    const cosY = Math.cos(ny * Math.PI * 8) * 18;
    const quadY = (gy >> 7) & 1;
    const leftBase = 42 + ny * 60;
    const rightBase = 128 + ny * 72;
    const rowOff = y * tileW * 4;
    for (let x = 0; x < tileW; x += 1) {
      const quad = quadX[x] ^ quadY;
      const wave = sinX[x] + cosY;
      const baseLuma = isRightHalf[x] ? rightBase : leftBase;
      const idx = rowOff + x * 4;
      const r = Math.round(baseLuma + wave + (quad ? 14 : -12));
      const g = Math.round(baseLuma * 0.94 + (quad ? -8 : 10) + sinX[x] * 0.4);
      const b = Math.round(baseLuma * 0.86 + 22 - wave * 0.45);
      out[idx] = r < 0 ? 0 : r > 255 ? 255 : r;
      out[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      out[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      out[idx + 3] = 255;
    }
  }
}

export function buildClahe4kVectorMixFixture(options?: {
  width?: number;
  height?: number;
}): Clahe4kVectorMixFixture {
  const width = options?.width ?? 3840;
  const height = options?.height ?? 2160;
  const rng = createDeterministicPrng(VISUAL_ORACLE_SEED ^ 0x4b01);
  const annotations: Annotation[] = [
    {
      id: "oracle-4k-holed",
      cls: "building",
      source: "manual",
      conf: 1,
      x: 0.14,
      y: 0.16,
      w: 0.28,
      h: 0.36,
      z_order: 1,
      polygon: [
        [0.14, 0.16],
        [0.42, 0.16],
        [0.42, 0.52],
        [0.14, 0.52],
      ],
      holes: [
        [
          [0.22, 0.24],
          [0.34, 0.24],
          [0.34, 0.42],
          [0.22, 0.42],
        ],
      ],
    },
    {
      id: "oracle-4k-rot-1",
      cls: "car",
      source: "manual",
      conf: 1,
      x: 0.52,
      y: 0.22,
      w: 0.24,
      h: 0.18,
      z_order: 2,
      geometry: {
        type: "rotated_bbox",
        cx: 0.64,
        cy: 0.31,
        w: 0.22,
        h: 0.14,
        angle: 18,
      },
    },
    {
      id: "oracle-4k-polyline",
      cls: "lane",
      source: "manual",
      conf: 1,
      x: 0.08,
      y: 0.62,
      w: 0.84,
      h: 0.26,
      z_order: 3,
      polyline: [
        [0.08, 0.84],
        [0.32, 0.64],
        [0.62, 0.86],
        [0.92, 0.66],
      ],
    },
  ];
  for (let i = 0; i < 18; i += 1) {
    const bx = 0.05 + rng() * 0.82;
    const by = 0.06 + rng() * 0.8;
    const bw = 0.04 + rng() * 0.08;
    const bh = 0.04 + rng() * 0.08;
    annotations.push({
      id: `oracle-4k-box-${i}`,
      cls: i % 2 === 0 ? "car" : "pedestrian",
      source: "manual",
      conf: 1,
      x: bx,
      y: by,
      w: bw,
      h: bh,
      z_order: 10 + i,
    });
  }
  return {
    scenarioId: "clahe-4k-vector-mix",
    viewport: {
      canvasWidth: width,
      canvasHeight: height,
      dpr: VISUAL_ORACLE_DPR,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    imageWidth: width,
    imageHeight: height,
    tileCols: 10,
    tileRows: 6,
    enhanceParams: {
      brightness: 1.06,
      contrast: 1.14,
      gamma: 1.28,
      invert: false,
      clahe: { enabled: true, clipLimit: 2.5, tilesX: 8, tilesY: 8 },
      rawCssFilter: "",
    },
    visual: {
      ...ORACLE_BASE_VISUAL,
      strokeWidth: 3,
      fillOpacity: 0.22,
    },
    objectColorState: ORACLE_OBJECT_COLOR_STATE,
    annotations,
  };
}

export interface MulticamProjection3dFixture {
  readonly scenarioId: "3d-multicam-projection";
  readonly width: number;
  readonly height: number;
  readonly nearPlaneZ: number;
  readonly calibration: SensorCalibration;
  readonly boxes: readonly SceneBox[];
  readonly positions: Float32Array;
  readonly disableNearClip: boolean;
}

export function buildMulticamProjection3dFixture(
  fault?: VisualOracleFault,
): MulticamProjection3dFixture {
  const width = 640;
  const height = 384;
  const calibration: SensorCalibration = {
    extrinsic: [0, -1, 0, 0, 0, 0, -1, 0.35, 1, 0, 0, -1.2, 0, 0, 0, 1],
    rect: [
      0.9998, -0.014, 0.012, 0, 0.014, 0.9998, -0.008, 0, -0.012, 0.008, 0.9998, 0, 0, 0, 0, 1,
    ],
    intrinsic: [540, 0, width / 2, 0, 540, height / 2, 0, 0, 1],
  };

  const boxes: SceneBox[] = [
    {
      id: "cam-box-front",
      label: "car-front",
      color: "#38bdf8",
      selected: false,
      center: [12.0, -1.4, -0.2],
      size: [4.4, 1.9, 1.6],
      rotation: [0, 0, 0.18],
    },
    {
      id: "cam-box-near-clip",
      label: "near-straddle",
      color: "#f97316",
      selected: false,
      center: [1.5, 0.4, 0.1],
      size: [2.8, 1.6, 1.4],
      rotation: [0, 0, -0.1],
    },
    {
      id: "cam-box-side",
      label: "truck-side",
      color: "#22c55e",
      selected: false,
      center: [20.5, 5.2, 0.5],
      size: [6.2, 2.4, 2.6],
      rotation: [0, 0, -0.26],
    },
  ];

  const rng = createDeterministicPrng(VISUAL_ORACLE_SEED ^ 0x3d05);
  const count = 4096;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const i3 = i * 3;
    if (i < 512) {
      positions[i3] = -2.0 + rng() * 3.1;
      positions[i3 + 1] = -3.0 + rng() * 6.0;
      positions[i3 + 2] = -1.2 + rng() * 2.4;
    } else if (i < 2560) {
      const t = (i - 512) / 2048;
      positions[i3] = 2.0 + t * 34.0;
      positions[i3 + 1] = (rng() - 0.5) * (4.0 + t * 18.0);
      positions[i3 + 2] = -1.6 + rng() * 0.4;
    } else {
      const box = boxes[i % boxes.length];
      positions[i3] = box.center[0] + (rng() - 0.5) * box.size[0];
      positions[i3 + 1] = box.center[1] + (rng() - 0.5) * box.size[1];
      positions[i3 + 2] = box.center[2] + (rng() - 0.5) * box.size[2];
    }
  }

  return {
    scenarioId: "3d-multicam-projection",
    width,
    height,
    nearPlaneZ: VISUAL_ORACLE_NEAR_PLANE_Z,
    calibration,
    boxes,
    positions,
    disableNearClip: fault === "clip-3d",
  };
}

export interface ClippedProjectedSegment {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  readonly clippedAtNearPlane: boolean;
}

export interface CpuProjectedBoxReference {
  readonly id: string;
  readonly color: string;
  readonly segments: readonly ClippedProjectedSegment[];
  readonly nearClippedEdgeCount: number;
}

export interface CpuProjectedPointReference {
  readonly index: number;
  readonly u: number;
  readonly v: number;
  readonly depth: number;
  readonly rgb: readonly [number, number, number];
}

export interface CpuMulticamProjectionReference {
  readonly boxes: readonly CpuProjectedBoxReference[];
  readonly visiblePoints: readonly CpuProjectedPointReference[];
  readonly totalProjectedSegments: number;
  readonly nearPlaneIntersectionCount: number;
  readonly behindNearPlanePointCount: number;
}

function transformWorldToRectCamera(
  x: number,
  y: number,
  z: number,
  calibration: SensorCalibration,
): readonly [number, number, number] {
  const e = calibration.extrinsic;
  let cx = e[0] * x + e[1] * y + e[2] * z + e[3];
  let cy = e[4] * x + e[5] * y + e[6] * z + e[7];
  let cz = e[8] * x + e[9] * y + e[10] * z + e[11];
  if (calibration.rect) {
    const r = calibration.rect;
    const rx = r[0] * cx + r[1] * cy + r[2] * cz + r[3];
    const ry = r[4] * cx + r[5] * cy + r[6] * cz + r[7];
    const rz = r[8] * cx + r[9] * cy + r[10] * cz + r[11];
    cx = rx;
    cy = ry;
    cz = rz;
  }
  return [cx, cy, cz];
}

function projectRectCameraPoint(
  cx: number,
  cy: number,
  cz: number,
  intrinsic: readonly number[],
): readonly [number, number, number] {
  const u = intrinsic[0] * cx + intrinsic[1] * cy + intrinsic[2] * cz;
  const v = intrinsic[3] * cx + intrinsic[4] * cy + intrinsic[5] * cz;
  const w = intrinsic[6] * cx + intrinsic[7] * cy + intrinsic[8] * cz;
  return [u / w, v / w, w];
}

export function depthToRgbColor(depth: number): readonly [number, number, number] {
  const norm = Math.max(0, Math.min(1, (depth - 1) / 35));
  const r = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 3))));
  const g = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 2))));
  const b = Math.round(255 * Math.max(0, Math.min(1, 1.5 - Math.abs(4 * norm - 1))));
  return [r, g, b];
}

export function compute3dMulticamProjectionReference(
  fixture: MulticamProjection3dFixture,
  options?: { readonly disableNearClip?: boolean },
): CpuMulticamProjectionReference {
  const nearZ = fixture.nearPlaneZ;
  const disableNearClip = options?.disableNearClip ?? fixture.disableNearClip;
  const { calibration, width, height } = fixture;
  const boxes: CpuProjectedBoxReference[] = [];
  let totalProjectedSegments = 0;
  let nearPlaneIntersectionCount = 0;

  for (const box of fixture.boxes) {
    const corners = psrToCorners(box.center, box.size, box.rotation);
    const camCorners = corners.map((corner) =>
      transformWorldToRectCamera(corner.x, corner.y, corner.z, calibration),
    );
    const segments: ClippedProjectedSegment[] = [];
    let nearClippedEdgeCount = 0;

    for (const [ia, ib] of BOX_EDGES) {
      let [ax, ay, az] = camCorners[ia];
      let [bx, by, bz] = camCorners[ib];
      let clippedAtNearPlane = false;

      if (!disableNearClip) {
        if (az < nearZ && bz < nearZ) continue;
        if (az < nearZ || bz < nearZ) {
          const t = (nearZ - az) / (bz - az);
          const ix = ax + (bx - ax) * t;
          const iy = ay + (by - ay) * t;
          if (az < nearZ) {
            ax = ix;
            ay = iy;
            az = nearZ;
          } else {
            bx = ix;
            by = iy;
            bz = nearZ;
          }
          clippedAtNearPlane = true;
          nearClippedEdgeCount += 1;
          nearPlaneIntersectionCount += 1;
        }
      } else {
        if (Math.abs(az) < 1e-4) az = az < 0 ? -1e-4 : 1e-4;
        if (Math.abs(bz) < 1e-4) bz = bz < 0 ? -1e-4 : 1e-4;
      }

      const [u0, v0] = projectRectCameraPoint(ax, ay, az, calibration.intrinsic);
      const [u1, v1] = projectRectCameraPoint(bx, by, bz, calibration.intrinsic);
      if (![u0, v0, u1, v1].every(Number.isFinite)) continue;
      segments.push({ u0, v0, u1, v1, clippedAtNearPlane });
    }

    totalProjectedSegments += segments.length;
    boxes.push({
      id: box.id,
      color: box.color ?? "#38bdf8",
      segments,
      nearClippedEdgeCount,
    });
  }

  const visiblePoints: CpuProjectedPointReference[] = [];
  let behindNearPlanePointCount = 0;
  const totalPoints = Math.floor(fixture.positions.length / 3);
  for (let i = 0; i < totalPoints; i += 1) {
    const i3 = i * 3;
    const [cx, cy, cz] = transformWorldToRectCamera(
      fixture.positions[i3],
      fixture.positions[i3 + 1],
      fixture.positions[i3 + 2],
      calibration,
    );
    if (cz < nearZ) {
      behindNearPlanePointCount += 1;
      if (!disableNearClip) continue;
    }
    const safeZ = Math.abs(cz) < 1e-4 ? (cz < 0 ? -1e-4 : 1e-4) : cz;
    const [u, v, depth] = projectRectCameraPoint(cx, cy, safeZ, calibration.intrinsic);
    if (!Number.isFinite(u) || !Number.isFinite(v)) continue;
    if (u < 0 || u >= width || v < 0 || v >= height) continue;
    visiblePoints.push({
      index: i,
      u,
      v,
      depth,
      rgb: depthToRgbColor(Math.abs(depth)),
    });
  }

  return {
    boxes,
    visiblePoints,
    totalProjectedSegments,
    nearPlaneIntersectionCount,
    behindNearPlanePointCount,
  };
}

export interface MainAndTriView3dFixture {
  readonly scenarioId: "3d-main-and-triview";
  readonly mainWidth: number;
  readonly mainHeight: number;
  readonly triViewWidth: number;
  readonly triViewHeight: number;
  readonly viewState: PointCloudViewState;
  readonly decodedFrame: DecodedPointCloudFrame;
  readonly boxes: readonly SceneBox[];
  readonly focusBox: Psr;
  readonly vicinityMargin: number;
  readonly triViewLayout: TriViewClientLayout;
}

export function buildMainAndTriView3dFixture(fault?: VisualOracleFault): MainAndTriView3dFixture {
  const mainWidth = 512;
  const mainHeight = 384;
  const paneSize = 192;
  const triViewWidth = paneSize * 3;
  const triViewHeight = paneSize;
  const rng = createDeterministicPrng(VISUAL_ORACLE_SEED ^ 0x3d06);

  const totalPoints = 6144;
  const positions = new Float32Array(totalPoints * 3);
  const heightColors = new Float32Array(totalPoints * 3);

  const focusBox: Psr = {
    center: [6.0, -1.5, 0.4],
    size: [4.2, 2.0, 1.8],
    rotation: [0, 0, 0.25],
  };
  const cosYaw = Math.cos(focusBox.rotation[2]);
  const sinYaw = Math.sin(focusBox.rotation[2]);

  for (let i = 0; i < totalPoints; i += 1) {
    const i3 = i * 3;
    let x = 0;
    let y = 0;
    let z = 0;
    if (i < 2048) {
      const lx = (rng() - 0.5) * focusBox.size[0] * 0.92;
      const ly = (rng() - 0.5) * focusBox.size[1] * 0.92;
      const lz = (rng() - 0.5) * focusBox.size[2] * 0.92;
      x = focusBox.center[0] + cosYaw * lx - sinYaw * ly;
      y = focusBox.center[1] + sinYaw * lx + cosYaw * ly;
      z = focusBox.center[2] + lz;
    } else if (i < 4096) {
      x = -6.0 + rng() * 24.0;
      y = -10.0 + rng() * 18.0;
      z = -0.6 + rng() * 0.2;
    } else {
      x = -4.0 + rng() * 5.0;
      y = 4.5 + rng() * 4.5;
      z = -0.2 + rng() * 3.2;
    }
    positions[i3] = x;
    positions[i3 + 1] = y;
    positions[i3 + 2] = z;

    const normZ = Math.max(0, Math.min(1, (z + 1.0) / 4.5));
    heightColors[i3] = 0.2 + 0.75 * normZ;
    heightColors[i3 + 1] = 0.85 - 0.45 * Math.abs(normZ - 0.5) * 2;
    heightColors[i3 + 2] = 0.95 - 0.7 * normZ;
  }

  const overviewBox = computeTriViewOverviewBox(positions, totalPoints);
  const decodedFrame: DecodedPointCloudFrame = {
    positions,
    heightColors,
    intensities: null,
    nativeRgb: null,
    totalPoints,
    renderedPoints: totalPoints,
    decimateStride: 1,
    groundZ: -0.5,
    zMin: -0.6,
    zMax: 3.0,
    viewCenter: [4.5, 0.0, 0.5],
    viewRadius: 16,
    overviewBox,
  };

  const boxes: SceneBox[] = [
    {
      id: "oracle-3d-focus",
      label: "focus-car",
      color: "#38bdf8",
      selected: false,
      center: [...focusBox.center],
      size: [...focusBox.size],
      rotation: [...focusBox.rotation],
    },
    {
      id: "oracle-3d-outer",
      label: "outer-cluster",
      color: "#f59e0b",
      selected: false,
      center: [-1.5, 6.75, 1.4],
      size: [5.0, 4.5, 3.2],
      rotation: [0, 0, -0.15],
    },
  ];

  const triViewLayout: TriViewClientLayout = {
    panel: { left: 0, top: 0, width: triViewWidth, height: triViewHeight },
    views: [
      { view: "top", left: 0, top: 0, width: paneSize, height: paneSize },
      { view: "side", left: paneSize, top: 0, width: paneSize, height: paneSize },
      { view: "front", left: paneSize * 2, top: 0, width: paneSize, height: paneSize },
    ],
  };

  return {
    scenarioId: "3d-main-and-triview",
    mainWidth,
    mainHeight,
    triViewWidth,
    triViewHeight,
    viewState: {
      mode: "orbit",
      position: [-6.5, -14.0, 11.5],
      target: [4.5, 0.0, 0.5],
      up: [0, 0, 1],
    },
    decodedFrame,
    boxes,
    focusBox:
      fault === "clip-3d"
        ? {
            center: [-1.5, 6.75, 1.4],
            size: [14.0, 12.0, 8.0],
            rotation: [0, 0, 0],
          }
        : focusBox,
    vicinityMargin: fault === "clip-3d" ? 6.0 : 0.6,
    triViewLayout,
  };
}

export interface CpuTriViewSliceBounds {
  readonly view: TriView;
  readonly halfW: number;
  readonly halfH: number;
  readonly paneRect: {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  };
  readonly projectedPointCount: number;
  readonly minPxX: number;
  readonly maxPxX: number;
  readonly minPxY: number;
  readonly maxPxY: number;
}

export interface CpuTriViewSliceReference {
  readonly totalPoints: number;
  readonly clippedPointCount: number;
  readonly excludedPointCount: number;
  readonly views: Record<TriView, CpuTriViewSliceBounds>;
}

export function compute3dTriViewSliceReference(
  fixture: MainAndTriView3dFixture,
): CpuTriViewSliceReference {
  const { decodedFrame, focusBox, vicinityMargin, triViewLayout } = fixture;
  const planes = boxLocalClipPlanes(
    focusBox.center,
    focusBox.size,
    focusBox.rotation,
    vicinityMargin,
  );
  const positions = decodedFrame.positions;
  const totalPoints = decodedFrame.renderedPoints;
  const insideIndices: number[] = [];
  const p = new THREE.Vector3();

  for (let i = 0; i < totalPoints; i += 1) {
    p.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
    let inside = true;
    for (const plane of planes) {
      if (plane.distanceToPoint(p) < 0) {
        inside = false;
        break;
      }
    }
    if (inside) insideIndices.push(i);
  }

  const center = new THREE.Vector3(focusBox.center[0], focusBox.center[1], focusBox.center[2]);
  const views = {} as Record<TriView, CpuTriViewSliceBounds>;

  for (const rect of triViewLayout.views) {
    const aspect = rect.width / rect.height;
    const { halfW, halfH } = frameOrtho(focusBox.size, rect.view, aspect, vicinityMargin, 1);
    const { u, v } = VIEW_AXES[rect.view];
    const axisU = boxAxisWorldDir(focusBox.rotation, u);
    const axisV = boxAxisWorldDir(focusBox.rotation, v);

    let projectedPointCount = 0;
    let minPxX = Infinity;
    let maxPxX = -Infinity;
    let minPxY = Infinity;
    let maxPxY = -Infinity;

    for (const idx of insideIndices) {
      p.set(
        positions[idx * 3] - center.x,
        positions[idx * 3 + 1] - center.y,
        positions[idx * 3 + 2] - center.z,
      );
      const localU = p.dot(axisU);
      const localV = p.dot(axisV);
      if (Math.abs(localU) > halfW || Math.abs(localV) > halfH) continue;
      const px = rect.left + ((localU + halfW) / (2 * halfW)) * rect.width;
      const py = rect.top + ((halfH - localV) / (2 * halfH)) * rect.height;
      projectedPointCount += 1;
      if (px < minPxX) minPxX = px;
      if (px > maxPxX) maxPxX = px;
      if (py < minPxY) minPxY = py;
      if (py > maxPxY) maxPxY = py;
    }

    views[rect.view] = {
      view: rect.view,
      halfW,
      halfH,
      paneRect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      projectedPointCount,
      minPxX,
      maxPxX,
      minPxY,
      maxPxY,
    };
  }

  return {
    totalPoints,
    clippedPointCount: insideIndices.length,
    excludedPointCount: totalPoints - insideIndices.length,
    views,
  };
}
