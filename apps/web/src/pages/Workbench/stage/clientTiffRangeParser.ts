import type { ImagePyramidManifestV1 } from "./imagePyramid";

export type HttpRangeReader = (
  offset: number,
  length: number,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

export interface TiffTileDirectory {
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly tilesX: number;
  readonly tilesY: number;
  readonly compression: number;
  readonly samplesPerPixel: number;
  readonly bitsPerSample: number;
  readonly photometric: number;
  readonly predictor: number;
  readonly tileOffsets: readonly number[];
  readonly tileByteCounts: readonly number[];
  readonly subIfdOffsets: readonly number[];
}

export interface ParsedTiffPyramid {
  readonly isBigTiff: boolean;
  readonly littleEndian: boolean;
  readonly levels: readonly TiffTileDirectory[];
}

const TAG_IMAGE_WIDTH = 256;
const TAG_IMAGE_LENGTH = 257;
const TAG_BITS_PER_SAMPLE = 258;
const TAG_COMPRESSION = 259;
const TAG_PHOTOMETRIC = 262;
const TAG_SAMPLES_PER_PIXEL = 277;
const TAG_PREDICTOR = 317;
const TAG_TILE_WIDTH = 322;
const TAG_TILE_LENGTH = 323;
const TAG_TILE_OFFSETS = 324;
const TAG_TILE_BYTE_COUNTS = 325;
const TAG_SUB_IFDS = 330;

const TYPE_SIZES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
  16: 8,
  17: 8,
  18: 8,
};

function readUint64AsNumber(view: DataView, offset: number, littleEndian: boolean): number {
  const lo = view.getUint32(littleEndian ? offset : offset + 4, littleEndian);
  const hi = view.getUint32(littleEndian ? offset + 4 : offset, littleEndian);
  return hi * 4294967296 + lo;
}

function readTypedArray(
  view: DataView,
  offset: number,
  fieldType: number,
  count: number,
  littleEndian: boolean,
): number[] {
  const out: number[] = [];
  const size = TYPE_SIZES[fieldType] ?? 1;
  for (let i = 0; i < count; i += 1) {
    const pos = offset + i * size;
    if (pos + size > view.byteLength) break;
    switch (fieldType) {
      case 1:
      case 7:
        out.push(view.getUint8(pos));
        break;
      case 3:
        out.push(view.getUint16(pos, littleEndian));
        break;
      case 4:
      case 13:
        out.push(view.getUint32(pos, littleEndian));
        break;
      case 16:
      case 18:
        out.push(readUint64AsNumber(view, pos, littleEndian));
        break;
      default:
        out.push(view.getUint8(pos));
        break;
    }
  }
  return out;
}

async function parseSingleIfd(
  reader: HttpRangeReader,
  ifdOffset: number,
  isBigTiff: boolean,
  littleEndian: boolean,
  signal?: AbortSignal,
): Promise<{ dir: TiffTileDirectory | null; nextIfdOffset: number }> {
  const countBytes = isBigTiff ? 8 : 2;
  const entrySize = isBigTiff ? 20 : 12;
  const nextOffsetBytes = isBigTiff ? 8 : 4;
  const inlineLimit = isBigTiff ? 8 : 4;

  const headBytes = await reader(ifdOffset, countBytes, signal);
  if (headBytes.byteLength < countBytes) {
    return { dir: null, nextIfdOffset: 0 };
  }
  const headView = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
  const entryCount = isBigTiff
    ? readUint64AsNumber(headView, 0, littleEndian)
    : headView.getUint16(0, littleEndian);
  if (entryCount <= 0 || entryCount > 4096) {
    return { dir: null, nextIfdOffset: 0 };
  }

  const bodyLen = entryCount * entrySize + nextOffsetBytes;
  const bodyBytes = await reader(ifdOffset + countBytes, bodyLen, signal);
  if (bodyBytes.byteLength < bodyLen) {
    return { dir: null, nextIfdOffset: 0 };
  }
  const bodyView = new DataView(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);

  const tags = new Map<number, number[]>();
  const deferredReads: Array<{ tag: number; type: number; count: number; offset: number }> = [];

  for (let i = 0; i < entryCount; i += 1) {
    const base = i * entrySize;
    const tag = bodyView.getUint16(base, littleEndian);
    const fieldType = bodyView.getUint16(base + 2, littleEndian);
    const count = isBigTiff
      ? readUint64AsNumber(bodyView, base + 4, littleEndian)
      : bodyView.getUint32(base + 4, littleEndian);
    const valuePos = isBigTiff ? base + 12 : base + 8;
    const typeSize = TYPE_SIZES[fieldType] ?? 1;
    const totalBytes = count * typeSize;

    const needed =
      tag === TAG_IMAGE_WIDTH ||
      tag === TAG_IMAGE_LENGTH ||
      tag === TAG_BITS_PER_SAMPLE ||
      tag === TAG_COMPRESSION ||
      tag === TAG_PHOTOMETRIC ||
      tag === TAG_SAMPLES_PER_PIXEL ||
      tag === TAG_PREDICTOR ||
      tag === TAG_TILE_WIDTH ||
      tag === TAG_TILE_LENGTH ||
      tag === TAG_TILE_OFFSETS ||
      tag === TAG_TILE_BYTE_COUNTS ||
      tag === TAG_SUB_IFDS;
    if (!needed) continue;

    if (totalBytes <= inlineLimit) {
      tags.set(tag, readTypedArray(bodyView, valuePos, fieldType, count, littleEndian));
    } else {
      const valueOffset = isBigTiff
        ? readUint64AsNumber(bodyView, valuePos, littleEndian)
        : bodyView.getUint32(valuePos, littleEndian);
      deferredReads.push({ tag, type: fieldType, count, offset: valueOffset });
    }
  }

  for (const item of deferredReads) {
    const byteLen = item.count * (TYPE_SIZES[item.type] ?? 1);
    const slice = await reader(item.offset, byteLen, signal);
    const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    tags.set(item.tag, readTypedArray(view, 0, item.type, item.count, littleEndian));
  }

  const nextPos = entryCount * entrySize;
  const nextIfdOffset = isBigTiff
    ? readUint64AsNumber(bodyView, nextPos, littleEndian)
    : bodyView.getUint32(nextPos, littleEndian);

  const width = tags.get(TAG_IMAGE_WIDTH)?.[0] ?? 0;
  const height = tags.get(TAG_IMAGE_LENGTH)?.[0] ?? 0;
  const tileWidth = tags.get(TAG_TILE_WIDTH)?.[0] ?? 0;
  const tileHeight = tags.get(TAG_TILE_LENGTH)?.[0] ?? 0;
  const tileOffsets = tags.get(TAG_TILE_OFFSETS) ?? [];
  const tileByteCounts = tags.get(TAG_TILE_BYTE_COUNTS) ?? [];

  if (
    width <= 0 ||
    height <= 0 ||
    tileWidth <= 0 ||
    tileHeight <= 0 ||
    tileOffsets.length === 0 ||
    tileOffsets.length !== tileByteCounts.length
  ) {
    return { dir: null, nextIfdOffset };
  }

  return {
    dir: {
      width,
      height,
      tileWidth,
      tileHeight,
      tilesX: Math.ceil(width / tileWidth),
      tilesY: Math.ceil(height / tileHeight),
      compression: tags.get(TAG_COMPRESSION)?.[0] ?? 1,
      samplesPerPixel: tags.get(TAG_SAMPLES_PER_PIXEL)?.[0] ?? 3,
      bitsPerSample: tags.get(TAG_BITS_PER_SAMPLE)?.[0] ?? 8,
      photometric: tags.get(TAG_PHOTOMETRIC)?.[0] ?? 2,
      predictor: tags.get(TAG_PREDICTOR)?.[0] ?? 1,
      tileOffsets,
      tileByteCounts,
      subIfdOffsets: tags.get(TAG_SUB_IFDS) ?? [],
    },
    nextIfdOffset,
  };
}

export async function parseTiledTiffHeader(
  reader: HttpRangeReader,
  signal?: AbortSignal,
): Promise<ParsedTiffPyramid | null> {
  const header = await reader(0, 16, signal);
  if (header.byteLength < 8) return null;
  const b0 = header[0];
  const b1 = header[1];
  const littleEndian = b0 === 0x49 && b1 === 0x49;
  const bigEndian = b0 === 0x4d && b1 === 0x4d;
  if (!littleEndian && !bigEndian) return null;

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const magic = view.getUint16(2, littleEndian);
  if (magic !== 42 && magic !== 43) return null;
  const isBigTiff = magic === 43;
  if (isBigTiff && header.byteLength < 16) return null;

  const firstIfdOffset = isBigTiff
    ? readUint64AsNumber(view, 8, littleEndian)
    : view.getUint32(4, littleEndian);

  const visited = new Set<number>();
  const levels: TiffTileDirectory[] = [];
  let offset = firstIfdOffset;

  while (offset > 0 && !visited.has(offset) && levels.length < 16) {
    visited.add(offset);
    const { dir, nextIfdOffset } = await parseSingleIfd(
      reader,
      offset,
      isBigTiff,
      littleEndian,
      signal,
    );
    if (dir) {
      levels.push(dir);
      for (const subOffset of dir.subIfdOffsets) {
        if (subOffset > 0 && !visited.has(subOffset) && levels.length < 16) {
          visited.add(subOffset);
          const sub = await parseSingleIfd(reader, subOffset, isBigTiff, littleEndian, signal);
          if (sub.dir) levels.push(sub.dir);
        }
      }
    }
    offset = nextIfdOffset;
  }

  if (levels.length === 0) return null;
  levels.sort((a, b) => b.width - a.width);
  return { isBigTiff, littleEndian, levels };
}

export function buildManifestFromTiffPyramid(
  parsed: ParsedTiffPyramid,
  sourceFingerprint: string,
): ImagePyramidManifestV1 {
  const sortedDesc = [...parsed.levels].sort((a, b) => b.width - a.width);
  const full = sortedDesc[0];
  const smallest = sortedDesc[sortedDesc.length - 1];
  return {
    schema: "aap-image-pyramid/v1",
    generation: 0,
    sourceFingerprint,
    normalizationVersion: "client-tiff-v1",
    width: full.width,
    height: full.height,
    tileSize: full.tileWidth,
    overlap: 0,
    format: "webp",
    levels: sortedDesc.map((dir, index) => ({
      level: index,
      scaleFactor: full.width / dir.width,
      width: dir.width,
      height: dir.height,
      columns: dir.tilesX,
      rows: dir.tilesY,
    })),
    overview: {
      width: smallest.width,
      height: smallest.height,
      contentDigest: sourceFingerprint,
    },
  };
}

export async function inflateDeflateBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("decompression_stream_unavailable");
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("deflate"));
  const outBuf = await new Response(stream).arrayBuffer();
  return new Uint8Array(outBuf);
}

export function unpackTiffRawTileToRgba(
  raw: Uint8Array,
  tileWidth: number,
  tileHeight: number,
  samplesPerPixel: number,
  bitsPerSample: number,
  littleEndian: boolean,
): Uint8ClampedArray {
  const pixels = tileWidth * tileHeight;
  const rgba = new Uint8ClampedArray(pixels * 4);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const is16 = bitsPerSample === 16;

  for (let i = 0; i < pixels; i += 1) {
    const out = i * 4;
    if (samplesPerPixel >= 3) {
      const base = i * samplesPerPixel * (is16 ? 2 : 1);
      if (is16) {
        rgba[out] = base + 1 < raw.byteLength ? view.getUint16(base, littleEndian) >> 8 : 0;
        rgba[out + 1] = base + 3 < raw.byteLength ? view.getUint16(base + 2, littleEndian) >> 8 : 0;
        rgba[out + 2] = base + 5 < raw.byteLength ? view.getUint16(base + 4, littleEndian) >> 8 : 0;
        rgba[out + 3] =
          samplesPerPixel >= 4 && base + 7 < raw.byteLength
            ? view.getUint16(base + 6, littleEndian) >> 8
            : 255;
      } else {
        rgba[out] = raw[base] ?? 0;
        rgba[out + 1] = raw[base + 1] ?? 0;
        rgba[out + 2] = raw[base + 2] ?? 0;
        rgba[out + 3] = samplesPerPixel >= 4 ? (raw[base + 3] ?? 255) : 255;
      }
    } else {
      const base = i * samplesPerPixel * (is16 ? 2 : 1);
      const v = is16
        ? base + 1 < raw.byteLength
          ? view.getUint16(base, littleEndian) >> 8
          : 0
        : (raw[base] ?? 0);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
    }
  }
  return rgba;
}
