/// <reference lib="es2021.weakref" />

import tgpu from "typegpu";
import * as d from "typegpu/data";
import type { Annotation } from "@/types";
import type { AiBox } from "../state/transforms";
import { fillAlpha, type AnnotationVisualConfig } from "../stage/annotationVisual";
import type { MaskCompareRenderableTile } from "../stage/shared/maskCompareTileStore";
import type { RasterMaskRenderRecord } from "../stage/shared/rasterMaskRender";
import type { SparseMaskRenderableTile } from "../stage/shared/sparseMaskTileStore";
import type { VideoMaskRenderRecord } from "../stage/videoMaskFrames";
import {
  resolveObjectColorForCanvas,
  type ObjectColorModeState,
} from "../state/objectColorModeStore";
import {
  packPremultipliedRgbaU32,
  parseCssColorToRgbBytes,
  VectorViewportUniformsSchema,
} from "./vectorPacker";

export const GpuBitMaskTileInstanceSchema = d.struct({
  worldRect: d.vec4f,
  rasterWidth: d.u32,
  rasterHeight: d.u32,
  wordOffset: d.u32,
  mode: d.u32,
  fillRgba: d.u32,
  strokeRgba: d.u32,
  pickId: d.u32,
  drawRank: d.u32,
});

export const MASK_TILE_INSTANCE_STRIDE_FLOATS = 12;

export const BIT_MASK_TILE_WGSL = tgpu.resolve({
  externals: {
    VectorViewportUniforms: VectorViewportUniformsSchema,
    GpuBitMaskTileInstance: GpuBitMaskTileInstanceSchema,
  },
  template: `
@group(0) @binding(0) var<uniform> vp: VectorViewportUniforms;
@group(0) @binding(1) var<storage, read> maskTiles: array<GpuBitMaskTileInstance>;
@group(0) @binding(2) var<storage, read> maskWords: array<u32>;

struct MaskVsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localUnit: vec2<f32>,
  @location(1) @interpolate(flat) instanceIdx: u32,
};

fn computePickDepth(drawRank: u32) -> f32 {
  let denom = f32(max(2u, vp.maxDrawRank + 2u));
  return f32(drawRank + 1u) / denom;
}

@vertex
fn vsBitMaskTile(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) iid: u32,
) -> MaskVsOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let c = corners[vid];
  let tile = maskTiles[iid];
  let worldPos = tile.worldRect.xy + c * tile.worldRect.zw;
  let screenPx = worldPos * vp.scale + vp.pan;

  var targetCanvas = vp.canvasSize;
  var localPx = screenPx;
  var zVal = 0.0;
  if (vp.isPickPass == 1u) {
    targetCanvas = vec2<f32>(1.0, 1.0);
    localPx = screenPx - vp.pickOriginPx;
    zVal = computePickDepth(tile.drawRank);
  } else if (vp.isPickPass == 2u) {
    zVal = computePickDepth(tile.drawRank);
  }

  let ndc = vec2<f32>(
    (localPx.x / targetCanvas.x) * 2.0 - 1.0,
    1.0 - (localPx.y / targetCanvas.y) * 2.0,
  );
  var out: MaskVsOut;
  out.pos = vec4<f32>(ndc, zVal, 1.0);
  out.localUnit = c;
  out.instanceIdx = iid;
  return out;
}

fn readMaskBit(wordOffset: u32, w: u32, h: u32, x: i32, y: i32) -> u32 {
  if (x < 0 || y < 0 || x >= i32(w) || y >= i32(h)) {
    return 0u;
  }
  let bitIdx = u32(y) * w + u32(x);
  let word = maskWords[wordOffset + (bitIdx >> 5u)];
  return (word >> (bitIdx & 31u)) & 1u;
}

fn readCompareCode(wordOffset: u32, w: u32, h: u32, x: i32, y: i32) -> u32 {
  if (x < 0 || y < 0 || x >= i32(w) || y >= i32(h)) {
    return 0u;
  }
  let codeIdx = u32(y) * w + u32(x);
  let word = maskWords[wordOffset + (codeIdx >> 4u)];
  return (word >> ((codeIdx & 15u) * 2u)) & 3u;
}

@fragment
fn fsBitMaskColor(in: MaskVsOut) -> @location(0) vec4<f32> {
  let tile = maskTiles[in.instanceIdx];
  let rx = clamp(i32(floor(in.localUnit.x * f32(tile.rasterWidth))), 0, i32(tile.rasterWidth) - 1);
  let ry = clamp(i32(floor(in.localUnit.y * f32(tile.rasterHeight))), 0, i32(tile.rasterHeight) - 1);

  if (tile.mode == 2u) {
    let code = readCompareCode(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx, ry);
    if (code == 0u) {
      discard;
    }
    let alpha = 0.72;
    if (code == 1u) {
      return vec4<f32>(vec3<f32>(217.0, 70.0, 239.0) / 255.0 * alpha, alpha);
    }
    if (code == 2u) {
      return vec4<f32>(vec3<f32>(6.0, 182.0, 212.0) / 255.0 * alpha, alpha);
    }
    let stripePhase = (u32(max(0.0, in.pos.x)) + u32(max(0.0, in.pos.y))) & 7u;
    let stripeBoost = select(0.88, 1.05, stripePhase < 4u);
    let baseRgb = clamp((vec3<f32>(245.0, 158.0, 11.0) / 255.0) * stripeBoost, vec3<f32>(0.0), vec3<f32>(1.0));
    return vec4<f32>(baseRgb * alpha, alpha);
  }

  let bit = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx, ry);
  if (bit == 0u) {
    discard;
  }

  if (tile.mode == 1u) {
    return unpack4x8unorm(tile.fillRgba);
  }

  let worldPerRasterX = tile.worldRect.z / max(1.0, f32(tile.rasterWidth));
  let stepTexels = max(1, i32(round(1.35 / max(1e-4, vp.scale * worldPerRasterX))));
  let n0 = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx - stepTexels, ry);
  let n1 = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx + stepTexels, ry);
  let n2 = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx, ry - stepTexels);
  let n3 = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx, ry + stepTexels);
  let isBorder = (n0 & n1 & n2 & n3) == 0u;
  return select(unpack4x8unorm(tile.fillRgba), unpack4x8unorm(tile.strokeRgba), isBorder);
}

@fragment
fn fsBitMaskPick(in: MaskVsOut) -> @location(0) u32 {
  let tile = maskTiles[in.instanceIdx];
  if (tile.pickId == 0u || tile.mode == 2u) {
    discard;
  }
  let rx = clamp(i32(floor(in.localUnit.x * f32(tile.rasterWidth))), 0, i32(tile.rasterWidth) - 1);
  let ry = clamp(i32(floor(in.localUnit.y * f32(tile.rasterHeight))), 0, i32(tile.rasterHeight) - 1);
  let bit = readMaskBit(tile.wordOffset, tile.rasterWidth, tile.rasterHeight, rx, ry);
  if (bit == 0u) {
    discard;
  }
  return tile.pickId;
}
`,
});

export function packAlphaBytesToU32Words(alpha: Uint8Array): Uint32Array {
  const wordCount = Math.max(1, Math.ceil(alpha.length / 32));
  const words = new Uint32Array(wordCount);
  for (let i = 0; i < alpha.length; i += 1) {
    if (alpha[i] !== 0) {
      words[i >>> 5] |= 1 << (i & 31);
    }
  }
  return words;
}

export function packBitBytesToU32Words(packedBits: Uint8Array, pixelCount: number): Uint32Array {
  const wordCount = Math.max(1, Math.ceil(pixelCount / 32));
  const paddedBytes = new Uint8Array(wordCount * 4);
  const copyLen = Math.min(packedBits.length, paddedBytes.length);
  paddedBytes.set(packedBits.subarray(0, copyLen));
  const remBits = pixelCount & 31;
  if (remBits !== 0 && pixelCount > 0) {
    const lastWordIdx = Math.floor((pixelCount - 1) / 32);
    const view = new Uint32Array(paddedBytes.buffer);
    const validMask = remBits === 32 ? 0xffff_ffff : ((1 << remBits) - 1) >>> 0;
    view[lastWordIdx] &= validMask;
    return view;
  }
  return new Uint32Array(paddedBytes.buffer);
}

export function packCompareCodesToU32Words(codes: Uint8Array): Uint32Array {
  const wordCount = Math.max(1, Math.ceil(codes.length / 16));
  const words = new Uint32Array(wordCount);
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i] & 3;
    if (code !== 0) {
      words[i >>> 4] |= code << ((i & 15) * 2);
    }
  }
  return words;
}

export function readPackedMaskBitOracle(
  words: Uint32Array,
  wordOffset: number,
  pixelIndex: number,
): boolean {
  const w = words[wordOffset + (pixelIndex >>> 5)] ?? 0;
  return ((w >>> (pixelIndex & 31)) & 1) === 1;
}

export function readPackedCompareCodeOracle(
  words: Uint32Array,
  wordOffset: number,
  pixelIndex: number,
): number {
  const w = words[wordOffset + (pixelIndex >>> 4)] ?? 0;
  return (w >>> ((pixelIndex & 15) * 2)) & 3;
}

interface PackedVideoMaskWords {
  readonly words: Uint32Array;
  readonly cropW: number;
  readonly cropH: number;
}

interface PendingMaskDraw {
  readonly worldX: number;
  readonly worldY: number;
  readonly worldW: number;
  readonly worldH: number;
  readonly rasterW: number;
  readonly rasterH: number;
  readonly mode: 0 | 1 | 2;
  readonly fillRgba: number;
  readonly strokeRgba: number;
  readonly annotationId: string | null;
  readonly words: Uint32Array;
}

function sameDraw(a: PendingMaskDraw, b: PendingMaskDraw): boolean {
  return (
    a.worldX === b.worldX &&
    a.worldY === b.worldY &&
    a.worldW === b.worldW &&
    a.worldH === b.worldH &&
    a.rasterW === b.rasterW &&
    a.rasterH === b.rasterH &&
    a.mode === b.mode &&
    a.fillRgba === b.fillRgba &&
    a.strokeRgba === b.strokeRgba &&
    a.annotationId === b.annotationId &&
    a.words === b.words
  );
}

interface MaskBufferDirtyRanges {
  readonly previous: ArrayBuffer;
  readonly ranges: readonly { offset: number; size: number }[];
}

const MAX_MASK_UPLOAD_RANGES = 32;

function resolveUpload(
  data: ArrayBuffer,
  previous: ArrayBuffer | undefined,
): { data: ArrayBuffer; hint?: MaskBufferDirtyRanges } {
  if (!previous || previous === data || previous.byteLength !== data.byteLength) return { data };
  const before = new Uint32Array(previous);
  const after = new Uint32Array(data);
  const ranges: { offset: number; size: number }[] = [];
  let start = 0;
  while (start < after.length) {
    if (before[start] === after[start]) {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < after.length && before[end] !== after[end]) end += 1;
    if (end - start === after.length || ranges.length === MAX_MASK_UPLOAD_RANGES) return { data };
    ranges.push({ offset: start * 4, size: (end - start) * 4 });
    start = end;
  }
  return ranges.length > 0 ? { data, hint: { previous, ranges } } : { data: previous };
}

interface PickableBitMaskEntry {
  readonly annotationId: string;
  readonly pickId: number;
  readonly drawRank: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldW: number;
  readonly worldH: number;
  readonly rasterW: number;
  readonly rasterH: number;
  readonly words: Uint32Array;
}

export interface BitMaskScenePackInput {
  readonly imgW: number;
  readonly imgH: number;
  readonly visual: AnnotationVisualConfig;
  readonly fadedOpacity: number;
  readonly objectColorState: ObjectColorModeState;
  readonly aiBoxes?: readonly AiBox[];
  readonly fadedAiIds?: ReadonlySet<string>;
  readonly visibleUserBoxById?: ReadonlyMap<string, Annotation>;
  readonly predictionMaskRecords?: readonly RasterMaskRenderRecord<"prediction">[];
  readonly annotationMaskRecords?: readonly RasterMaskRenderRecord<"annotation" | string>[];
  readonly videoMaskRecords?: readonly VideoMaskRenderRecord[];
  readonly maskColorById?: ReadonlyMap<string, string>;
  readonly tiledEditorTiles?: readonly SparseMaskRenderableTile[];
  readonly tiledEditorColor?: readonly [number, number, number];
  readonly tiledEditorOpacity?: number;
  readonly compareTiles?: readonly MaskCompareRenderableTile[];
  readonly excludedIds: ReadonlySet<string>;
  readonly startingDrawRank?: number;
  readonly startingPickId?: number;
}

export interface PackedBitMaskSceneBuffers {
  readonly tileInstancesData: ArrayBuffer;
  readonly tileCount: number;
  readonly maskWordsData: ArrayBuffer;
  readonly maskWordCount: number;
  readonly nextDrawRank: number;
  readonly nextPickId: number;
  readonly pickIdToAnnotationId: readonly string[];
  readonly revision: number;
  readonly dirtyRanges?: {
    readonly tileInstancesData?: MaskBufferDirtyRanges;
    readonly maskWordsData?: MaskBufferDirtyRanges;
  };
}

export class IncrementalBitMaskPacker {
  private readonly rasterWordCache = new WeakMap<
    Uint8Array,
    { cacheKey: string; words: Uint32Array }
  >();
  private readonly sparseWordCache = new WeakMap<
    Uint8Array,
    { revision: number; pixelCount: number; isPacked: boolean; words: Uint32Array }
  >();
  private readonly compareWordCache = new WeakMap<Uint8Array, Uint32Array>();
  private readonly videoWordsByDecodedAlpha = new WeakMap<Uint8Array, PackedVideoMaskWords>();
  private lastScene: {
    draws: readonly PendingMaskDraw[];
    startingDrawRank: number;
    startingPickId: number;
    packed: PackedBitMaskSceneBuffers;
    pickEntries: readonly PickableBitMaskEntry[];
  } | null = null;

  private getOrPackRecordWords(record: RasterMaskRenderRecord): Uint32Array {
    const {
      crop: { alpha },
      cacheKey,
    } = record;
    const cached = this.rasterWordCache.get(alpha);
    if (cached?.cacheKey === cacheKey) return cached.words;
    const words = packAlphaBytesToU32Words(alpha);
    this.rasterWordCache.set(alpha, { cacheKey, words });
    return words;
  }

  private getOrPackSparseTileWords(tile: SparseMaskRenderableTile): Uint32Array {
    const pixelCount = tile.width * tile.height;
    const packedBits =
      tile.packedBits && tile.packedBits.length >= Math.ceil(pixelCount / 8)
        ? tile.packedBits
        : undefined;
    const source = packedBits ?? tile.alpha;
    const isPacked = packedBits !== undefined;
    const cached = this.sparseWordCache.get(source);
    if (
      cached?.revision === tile.revision &&
      cached.pixelCount === pixelCount &&
      cached.isPacked === isPacked
    ) {
      return cached.words;
    }
    const words = packedBits
      ? packBitBytesToU32Words(packedBits, pixelCount)
      : packAlphaBytesToU32Words(tile.alpha);
    this.sparseWordCache.set(source, { revision: tile.revision, pixelCount, isPacked, words });
    return words;
  }

  private getOrPackCompareWords(codes: Uint8Array): Uint32Array {
    const cached = this.compareWordCache.get(codes);
    if (cached) return cached;
    const words = packCompareCodesToU32Words(codes);
    this.compareWordCache.set(codes, words);
    return words;
  }

  private getOrPackVideoRecordWords(record: VideoMaskRenderRecord): PackedVideoMaskWords {
    const { alpha, width, height, geom } = record;
    const cached = this.videoWordsByDecodedAlpha.get(alpha);
    if (cached) return cached;
    const cropX = Math.max(0, Math.min(width - 1, Math.round(geom.x * width)));
    const cropY = Math.max(0, Math.min(height - 1, Math.round(geom.y * height)));
    const cropW = Math.max(1, Math.min(width - cropX, Math.round(geom.w * width)));
    const cropH = Math.max(1, Math.min(height - cropY, Math.round(geom.h * height)));
    const words = new Uint32Array(Math.ceil((cropW * cropH) / 32));
    if (alpha.length >= width * height) {
      let pixel = 0;
      for (let row = 0; row < cropH; row += 1) {
        const srcStart = (cropY + row) * width + cropX;
        for (let col = 0; col < cropW; col += 1, pixel += 1) {
          if (alpha[srcStart + col] !== 0) words[pixel >>> 5] |= 1 << (pixel & 31);
        }
      }
    }
    const packed = { words, cropW, cropH };
    this.videoWordsByDecodedAlpha.set(alpha, packed);
    return packed;
  }

  packMaskScene(input: BitMaskScenePackInput): PackedBitMaskSceneBuffers {
    const {
      imgW,
      imgH,
      visual,
      fadedOpacity,
      objectColorState,
      aiBoxes = [],
      fadedAiIds,
      visibleUserBoxById,
      predictionMaskRecords = [],
      annotationMaskRecords = [],
      videoMaskRecords = [],
      maskColorById,
      tiledEditorTiles = [],
      tiledEditorColor = [220, 38, 38],
      tiledEditorOpacity = visual.fillOpacitySelected,
      compareTiles = [],
      excludedIds,
      startingDrawRank = 0,
      startingPickId = 1,
    } = input;

    const draws: PendingMaskDraw[] = [];
    let totalWords = 0;

    for (const rec of predictionMaskRecords) {
      if (excludedIds.has(rec.id)) continue;
      if (rec.crop.width <= 0 || rec.crop.height <= 0) continue;
      const ai = aiBoxes.find((b) => b.id === rec.id);
      const colorHex =
        maskColorById?.get(rec.id) ??
        resolveObjectColorForCanvas(rec.id, ai?.cls ?? "mask", objectColorState);
      const rgb = parseCssColorToRgbBytes(colorHex);
      const opacityScale = fadedAiIds?.has(rec.id) ? fadedOpacity : 1;
      const fa = fillAlpha(rec.selected, visual) * opacityScale;
      const words = this.getOrPackRecordWords(rec);
      const sx = rec.sourceWidth > 0 ? imgW / rec.sourceWidth : 1;
      const sy = rec.sourceHeight > 0 ? imgH / rec.sourceHeight : 1;
      draws.push({
        worldX: rec.crop.x * sx,
        worldY: rec.crop.y * sy,
        worldW: rec.crop.width * sx,
        worldH: rec.crop.height * sy,
        rasterW: rec.crop.width,
        rasterH: rec.crop.height,
        mode: 0,
        fillRgba: packPremultipliedRgbaU32(rgb, Math.max(0.18, fa)),
        strokeRgba: packPremultipliedRgbaU32(rgb, 0.92 * opacityScale),
        annotationId: rec.id,
        words,
      });
      totalWords += words.length;
    }

    for (const rec of annotationMaskRecords) {
      if (excludedIds.has(rec.id)) continue;
      if (rec.crop.width <= 0 || rec.crop.height <= 0) continue;
      const ann = visibleUserBoxById?.get(rec.id);
      const colorHex =
        maskColorById?.get(rec.id) ??
        resolveObjectColorForCanvas(rec.id, ann?.cls ?? "mask", objectColorState);
      const rgb = parseCssColorToRgbBytes(colorHex);
      const fa = fillAlpha(rec.selected, visual);
      const words = this.getOrPackRecordWords(rec);
      const sx = rec.sourceWidth > 0 ? imgW / rec.sourceWidth : 1;
      const sy = rec.sourceHeight > 0 ? imgH / rec.sourceHeight : 1;
      draws.push({
        worldX: rec.crop.x * sx,
        worldY: rec.crop.y * sy,
        worldW: rec.crop.width * sx,
        worldH: rec.crop.height * sy,
        rasterW: rec.crop.width,
        rasterH: rec.crop.height,
        mode: 0,
        fillRgba: packPremultipliedRgbaU32(rgb, Math.max(0.22, fa)),
        strokeRgba: packPremultipliedRgbaU32(rgb, 0.95),
        annotationId: rec.id,
        words,
      });
      totalWords += words.length;
    }

    if (videoMaskRecords.length > 0) {
      const sortedVideoMasks = [...videoMaskRecords].sort((a, b) => a.zOrder - b.zOrder);
      for (const rec of sortedVideoMasks) {
        if (excludedIds.has(rec.id)) continue;
        if (rec.geom.w <= 0 || rec.geom.h <= 0 || rec.width <= 0 || rec.height <= 0) continue;
        const rgb = parseCssColorToRgbBytes(rec.color);
        const fa = fillAlpha(rec.selected, visual);
        const { words, cropW, cropH } = this.getOrPackVideoRecordWords(rec);
        draws.push({
          worldX: rec.geom.x * imgW,
          worldY: rec.geom.y * imgH,
          worldW: rec.geom.w * imgW,
          worldH: rec.geom.h * imgH,
          rasterW: cropW,
          rasterH: cropH,
          mode: 0,
          fillRgba: packPremultipliedRgbaU32(rgb, Math.max(0.2, fa)),
          strokeRgba: packPremultipliedRgbaU32(rgb, 0.94),
          annotationId: rec.source === "tracker" ? null : rec.id,
          words,
        });
        totalWords += words.length;
      }
    }

    for (const cmp of compareTiles) {
      if (cmp.rasterWidth <= 0 || cmp.rasterHeight <= 0) continue;
      const words = this.getOrPackCompareWords(cmp.codes);
      draws.push({
        worldX: cmp.x,
        worldY: cmp.y,
        worldW: cmp.width,
        worldH: cmp.height,
        rasterW: cmp.rasterWidth,
        rasterH: cmp.rasterHeight,
        mode: 2,
        fillRgba: 0,
        strokeRgba: 0,
        annotationId: null,
        words,
      });
      totalWords += words.length;
    }

    const editorFillRgba = packPremultipliedRgbaU32(tiledEditorColor, tiledEditorOpacity);
    for (const tile of tiledEditorTiles) {
      if (tile.width <= 0 || tile.height <= 0) continue;
      const words = this.getOrPackSparseTileWords(tile);
      draws.push({
        worldX: tile.x,
        worldY: tile.y,
        worldW: tile.width,
        worldH: tile.height,
        rasterW: tile.width,
        rasterH: tile.height,
        mode: 1,
        fillRgba: editorFillRgba,
        strokeRgba: editorFillRgba,
        annotationId: null,
        words,
      });
      totalWords += words.length;
    }

    const previous = this.lastScene;
    if (
      previous &&
      previous.startingDrawRank === startingDrawRank &&
      previous.startingPickId === startingPickId &&
      previous.draws.length === draws.length &&
      draws.every((draw, i) => sameDraw(draw, previous.draws[i]))
    ) {
      return previous.packed;
    }

    const instF32 = new Float32Array(Math.max(1, draws.length) * MASK_TILE_INSTANCE_STRIDE_FLOATS);
    const instU32 = new Uint32Array(instF32.buffer);
    const reusableWordData =
      previous?.draws.length === draws.length &&
      draws.every((draw, i) => draw.words === previous.draws[i].words)
        ? previous.packed.maskWordsData
        : undefined;
    const maskWordsData = reusableWordData ?? new ArrayBuffer(Math.max(1, totalWords) * 4);
    const wordArr = reusableWordData ? null : new Uint32Array(maskWordsData);

    let wordCursor = 0;
    let drawRank = startingDrawRank;
    const pickIdToAnnotationId: string[] = new Array(startingPickId).fill("");
    const nextPickEntries: PickableBitMaskEntry[] = [];

    for (let i = 0; i < draws.length; i += 1) {
      const item = draws[i];
      drawRank += 1;
      let pickId = 0;
      if (item.annotationId !== null) {
        pickId = pickIdToAnnotationId.length;
        pickIdToAnnotationId.push(item.annotationId);
        nextPickEntries.push({
          annotationId: item.annotationId,
          pickId,
          drawRank,
          worldX: item.worldX,
          worldY: item.worldY,
          worldW: item.worldW,
          worldH: item.worldH,
          rasterW: item.rasterW,
          rasterH: item.rasterH,
          words: item.words,
        });
      }

      const base = i * MASK_TILE_INSTANCE_STRIDE_FLOATS;
      instF32[base] = item.worldX;
      instF32[base + 1] = item.worldY;
      instF32[base + 2] = item.worldW;
      instF32[base + 3] = item.worldH;
      instU32[base + 4] = item.rasterW;
      instU32[base + 5] = item.rasterH;
      instU32[base + 6] = wordCursor;
      instU32[base + 7] = item.mode;
      instU32[base + 8] = item.fillRgba;
      instU32[base + 9] = item.strokeRgba;
      instU32[base + 10] = pickId;
      instU32[base + 11] = drawRank;

      wordArr?.set(item.words, wordCursor);
      wordCursor += item.words.length;
    }

    const tileUpload = resolveUpload(instF32.buffer, previous?.packed.tileInstancesData);
    const wordUpload = resolveUpload(maskWordsData, previous?.packed.maskWordsData);
    const packed: PackedBitMaskSceneBuffers = {
      tileInstancesData: tileUpload.data,
      tileCount: draws.length,
      maskWordsData: wordUpload.data,
      maskWordCount: wordCursor,
      nextDrawRank: drawRank,
      nextPickId: pickIdToAnnotationId.length,
      pickIdToAnnotationId,
      revision: (previous?.packed.revision ?? 0) + 1,
      ...(tileUpload.hint || wordUpload.hint
        ? {
            dirtyRanges: {
              ...(tileUpload.hint ? { tileInstancesData: tileUpload.hint } : {}),
              ...(wordUpload.hint ? { maskWordsData: wordUpload.hint } : {}),
            },
          }
        : {}),
    };
    this.lastScene = {
      draws,
      startingDrawRank,
      startingPickId,
      packed,
      pickEntries: nextPickEntries,
    };
    return packed;
  }

  pickExactAtNormalizedPoint(
    normX: number,
    normY: number,
    imgW: number,
    imgH: number,
  ): { annotationId: string; pickId: number; drawRank: number } | null {
    const scene = this.lastScene;
    if (!scene || imgW <= 0 || imgH <= 0) return null;
    const worldX = normX * imgW;
    const worldY = normY * imgH;
    for (let i = scene.pickEntries.length - 1; i >= 0; i -= 1) {
      const e = scene.pickEntries[i];
      if (
        worldX < e.worldX ||
        worldY < e.worldY ||
        worldX >= e.worldX + e.worldW ||
        worldY >= e.worldY + e.worldH
      ) {
        continue;
      }
      const rx = Math.min(
        e.rasterW - 1,
        Math.max(0, Math.floor(((worldX - e.worldX) / Math.max(1e-6, e.worldW)) * e.rasterW)),
      );
      const ry = Math.min(
        e.rasterH - 1,
        Math.max(0, Math.floor(((worldY - e.worldY) / Math.max(1e-6, e.worldH)) * e.rasterH)),
      );
      if (readPackedMaskBitOracle(e.words, 0, ry * e.rasterW + rx)) {
        return {
          annotationId: e.annotationId,
          pickId: e.pickId,
          drawRank: e.drawRank,
        };
      }
    }
    return null;
  }
}
