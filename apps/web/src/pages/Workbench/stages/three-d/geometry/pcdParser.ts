const MAX_PCD_HEADER_BYTES = 16_384;
const MAX_COMPRESSED_PCD_OUTPUT_BYTES = 128 * 1024 * 1024;

export class PcdDecodeError extends Error {
  override name = "PcdDecodeError";
}

interface PcdHeader {
  dataOffset: number;
  dataFormat: "ascii" | "binary" | "binary_compressed";
  points: number;
  fields: string[];
  sizes: number[];
  types: string[];
  counts: number[];
}

function parseHeaderInteger(token: string | undefined): number {
  return token !== undefined && /^\d+$/.test(token) ? Number(token) : NaN;
}

function parsePcdHeader(bytes: Uint8Array): PcdHeader | null {
  const maxHeaderBytes = Math.min(bytes.byteLength, MAX_PCD_HEADER_BYTES);
  let lineStart = 0;
  let dataOffset = -1;
  let dataFormat: PcdHeader["dataFormat"] | null = null;
  let declaredPoints: number | undefined;
  let width: number | undefined;
  let height = 1;
  let fields: string[] = [];
  let sizes: number[] = [];
  let types: string[] = [];
  let declaredCounts: number[] | undefined;

  for (let i = 0; i < maxHeaderBytes; i += 1) {
    const lineBreak = bytes[i] === 10 || bytes[i] === 13;
    if (!lineBreak && i !== maxHeaderBytes - 1) continue;
    const lineEnd = lineBreak ? i : i + 1;
    if (lineEnd > lineStart && bytes[lineStart] !== 35) {
      let line = "";
      for (let k = lineStart; k < lineEnd; k += 1) line += String.fromCharCode(bytes[k]);
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        const tokens = trimmed.split(/\s+/);
        const key = tokens[0].toUpperCase();
        if (key === "FIELDS") fields = tokens.slice(1);
        else if (key === "SIZE") sizes = tokens.slice(1).map(parseHeaderInteger);
        else if (key === "TYPE") types = tokens.slice(1).map((type) => type.toUpperCase());
        else if (key === "COUNT") declaredCounts = tokens.slice(1).map(parseHeaderInteger);
        else if (key === "WIDTH") width = parseHeaderInteger(tokens[1]);
        else if (key === "HEIGHT") height = parseHeaderInteger(tokens[1]);
        else if (key === "POINTS") declaredPoints = parseHeaderInteger(tokens[1]);
        else if (key === "DATA") {
          const format = tokens[1]?.toLowerCase();
          if (format !== "ascii" && format !== "binary" && format !== "binary_compressed") {
            return null;
          }
          if (format === "binary_compressed" && !lineBreak) {
            throw new PcdDecodeError("Missing compressed PCD payload");
          }
          dataFormat = format;
          dataOffset = i + (bytes[i] === 13 && bytes[i + 1] === 10 ? 2 : 1);
          break;
        }
      }
    }
    if (bytes[i] === 13 && bytes[i + 1] === 10) i += 1;
    lineStart = i + 1;
  }

  if (!dataFormat) return null;
  const dimensions = (width ?? 0) * height;
  const points = declaredPoints ?? dimensions;
  const counts = declaredCounts ?? fields.map(() => 1);
  const hasLayout =
    fields.length > 0 &&
    sizes.length === fields.length &&
    types.length === fields.length &&
    counts.length === fields.length &&
    Number.isSafeInteger(points);
  if (dataFormat === "binary_compressed") {
    if (
      !hasLayout ||
      !Number.isSafeInteger(height) ||
      !Number.isSafeInteger(width ?? 0) ||
      (width === undefined ? declaredPoints === undefined : points !== dimensions)
    ) {
      throw new PcdDecodeError("Invalid compressed PCD header");
    }
  } else if (!hasLayout) {
    return null;
  }
  return { dataOffset, dataFormat, points, fields, sizes, types, counts };
}

export function canUseLegacyPcdLoader(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i + 5 < bytes.length; i += 1) {
    if (bytes[i] !== 10 && bytes[i] !== 13) continue;
    if (
      (bytes[i + 1] | 32) !== 100 ||
      (bytes[i + 2] | 32) !== 97 ||
      (bytes[i + 3] | 32) !== 116 ||
      (bytes[i + 4] | 32) !== 97
    ) {
      continue;
    }
    const declaration = String.fromCharCode(...bytes.subarray(i, i + 24));
    const format = /^[\r\n]DATA\s(\S*)\s/i.exec(declaration)?.[1];
    return format === "ascii" || format === "binary";
  }
  return false;
}

export function decompressPcdLzf(src: Uint8Array, expectedLen: number): Uint8Array | null {
  if (!Number.isInteger(expectedLen) || expectedLen < 0) return null;
  if (expectedLen === 0) return src.length === 0 ? new Uint8Array(0) : null;
  const out = new Uint8Array(expectedLen);
  let inPos = 0;
  let outPos = 0;
  const inLen = src.length;
  while (inPos < inLen) {
    const ctrl = src[inPos++];
    if (ctrl < 32) {
      const literalLen = ctrl + 1;
      if (outPos + literalLen > expectedLen || inPos + literalLen > inLen) return null;
      out.set(src.subarray(inPos, inPos + literalLen), outPos);
      inPos += literalLen;
      outPos += literalLen;
    } else {
      let len = ctrl >>> 5;
      let ref = outPos - ((ctrl & 0x1f) << 8) - 1;
      if (inPos >= inLen) return null;
      if (len === 7) {
        len += src[inPos++];
        if (inPos >= inLen) return null;
      }
      ref -= src[inPos++];
      len += 2;
      if (ref < 0 || outPos + len > expectedLen) return null;
      if (outPos - ref >= len) {
        out.copyWithin(outPos, ref, ref + len);
        outPos += len;
      } else {
        for (let i = 0; i < len; i += 1) {
          out[outPos++] = out[ref++];
        }
      }
    }
  }
  if (outPos !== expectedLen) return null;
  return out;
}

export function compressPcdLzf(src: Uint8Array): Uint8Array {
  const inLen = src.length;
  if (inLen === 0) return new Uint8Array(0);
  const hashLog = 15;
  const hashTable = new Int32Array(1 << hashLog).fill(-1);
  const out = new Uint8Array(inLen + Math.ceil(inLen / 31) + 16);
  let inPos = 0;
  let outPos = 0;
  let litCount = 0;
  let litCtrlPos = 0;

  const flushLiterals = (): void => {
    if (litCount > 0) {
      out[litCtrlPos] = litCount - 1;
      litCount = 0;
    }
  };

  const emitLiteral = (byteVal: number): void => {
    if (litCount === 0) {
      litCtrlPos = outPos++;
    }
    out[outPos++] = byteVal;
    litCount += 1;
    if (litCount === 32) {
      flushLiterals();
    }
  };

  const hashAt = (idx: number): number => {
    const v = (src[idx] << 16) | (src[idx + 1] << 8) | src[idx + 2];
    return (((v >>> (24 - hashLog)) - v * 5) & ((1 << hashLog) - 1)) >>> 0;
  };

  while (inPos < inLen) {
    if (inPos + 3 <= inLen) {
      const h = hashAt(inPos);
      const ref = hashTable[h];
      hashTable[h] = inPos;
      const dist = inPos - ref - 1;
      if (
        ref >= 0 &&
        dist < 8192 &&
        src[ref] === src[inPos] &&
        src[ref + 1] === src[inPos + 1] &&
        src[ref + 2] === src[inPos + 2]
      ) {
        const maxLen = Math.min(264, inLen - inPos);
        let len = 3;
        while (len < maxLen && src[ref + len] === src[inPos + len]) {
          len += 1;
        }
        flushLiterals();
        const adjLen = len - 2;
        if (adjLen < 7) {
          out[outPos++] = (adjLen << 5) | (dist >>> 8);
        } else {
          out[outPos++] = (7 << 5) | (dist >>> 8);
          out[outPos++] = adjLen - 7;
        }
        out[outPos++] = dist & 0xff;
        const limit = Math.min(inPos + len, inLen - 2);
        for (let k = inPos + 1; k < limit; k += 1) {
          hashTable[hashAt(k)] = k;
        }
        inPos += len;
        continue;
      }
    }
    emitLiteral(src[inPos++]);
  }
  flushLiterals();
  return out.subarray(0, outPos);
}

function readCompressedPcd(
  bytes: Uint8Array,
  header: PcdHeader,
  maxDecodedBytes: number,
): { data: Uint8Array; fieldBases: number[]; pointSteps: number[] } {
  const { fields, sizes, types, counts, points, dataOffset } = header;
  const fieldBases = new Array<number>(fields.length);
  const pointSteps = new Array<number>(fields.length);
  let pointBytes = 0;
  for (let f = 0; f < fields.length; f += 1) {
    const size = sizes[f];
    const type = types[f];
    const count = counts[f];
    const validSize =
      type === "F"
        ? size === 4 || size === 8
        : (type === "I" || type === "U") && (size === 1 || size === 2 || size === 4 || size === 8);
    if (!validSize || !Number.isSafeInteger(count) || count < 1) {
      throw new PcdDecodeError("Invalid compressed PCD field layout");
    }
    fieldBases[f] = pointBytes * points;
    pointSteps[f] = size * count;
    pointBytes += pointSteps[f];
  }

  const expectedSize = pointBytes * points;
  const byteLimit = Math.min(maxDecodedBytes, MAX_COMPRESSED_PCD_OUTPUT_BYTES);
  if (!Number.isSafeInteger(pointBytes) || !(expectedSize <= byteLimit)) {
    throw new PcdDecodeError("Compressed PCD exceeds the decode size limit");
  }

  const payloadOffset = dataOffset + 8;
  if (payloadOffset > bytes.byteLength) {
    throw new PcdDecodeError("Missing compressed PCD size header");
  }
  const sizeView = new DataView(bytes.buffer, dataOffset, 8);
  const compressedSize = sizeView.getUint32(0, true);
  const declaredSize = sizeView.getUint32(4, true);
  if (declaredSize !== expectedSize || compressedSize !== bytes.byteLength - payloadOffset) {
    throw new PcdDecodeError("Compressed PCD sizes do not match the header and payload");
  }

  const data = decompressPcdLzf(bytes.subarray(payloadOffset), expectedSize);
  if (!data) throw new PcdDecodeError("Invalid compressed PCD LZF data");
  return { data, fieldBases, pointSteps };
}

function readScalar(view: DataView, byteOffset: number, type: string, size: number): number {
  if (type === "F") {
    return size === 8 ? view.getFloat64(byteOffset, true) : view.getFloat32(byteOffset, true);
  }
  if (type === "I") {
    if (size === 1) return view.getInt8(byteOffset);
    if (size === 2) return view.getInt16(byteOffset, true);
    if (size === 8) return Number(view.getBigInt64(byteOffset, true));
    return view.getInt32(byteOffset, true);
  }
  if (size === 1) return view.getUint8(byteOffset);
  if (size === 2) return view.getUint16(byteOffset, true);
  if (size === 8) return Number(view.getBigUint64(byteOffset, true));
  return view.getUint32(byteOffset, true);
}

const POW10_NEG = [
  1, 1e-1, 1e-2, 1e-3, 1e-4, 1e-5, 1e-6, 1e-7, 1e-8, 1e-9, 1e-10, 1e-11, 1e-12, 1e-13, 1e-14, 1e-15,
];

function parseAsciiFloat(bytes: Uint8Array, start: number, end: number): number {
  let i = start;
  let sign = 1;
  if (i < end && bytes[i] === 45) {
    sign = -1;
    i += 1;
  } else if (i < end && bytes[i] === 43) {
    i += 1;
  }
  let intPart = 0;
  let digits = 0;
  while (i < end) {
    const c = bytes[i] - 48;
    if (c < 0 || c > 9) break;
    intPart = intPart * 10 + c;
    digits += 1;
    i += 1;
  }
  let fracPart = 0;
  let fracDigits = 0;
  if (i < end && bytes[i] === 46) {
    i += 1;
    while (i < end) {
      const c = bytes[i] - 48;
      if (c < 0 || c > 9) break;
      if (fracDigits < 15) {
        fracPart = fracPart * 10 + c;
        fracDigits += 1;
      }
      digits += 1;
      i += 1;
    }
  }
  if (digits === 0) return NaN;
  let val = intPart + (fracDigits > 0 ? fracPart * POW10_NEG[fracDigits] : 0);
  if (i < end && (bytes[i] === 101 || bytes[i] === 69)) {
    i += 1;
    let expSign = 1;
    if (i < end && bytes[i] === 45) {
      expSign = -1;
      i += 1;
    } else if (i < end && bytes[i] === 43) {
      i += 1;
    }
    let exp = 0;
    while (i < end) {
      const c = bytes[i] - 48;
      if (c < 0 || c > 9) break;
      exp = exp * 10 + c;
      i += 1;
    }
    val *= Math.pow(10, expSign * exp);
  }
  return sign * val;
}

const RGB_SCRATCH_F32 = new Float32Array(1);
const RGB_SCRATCH_U32 = new Uint32Array(RGB_SCRATCH_F32.buffer);

function unpackRgbUint32(packed: number, out: Float32Array, dst: number): void {
  out[dst] = ((packed >>> 16) & 0xff) / 255;
  out[dst + 1] = ((packed >>> 8) & 0xff) / 255;
  out[dst + 2] = (packed & 0xff) / 255;
}

function unpackAsciiRgb(raw: number, type: string, out: Float32Array, dst: number): void {
  if (type === "F") {
    RGB_SCRATCH_F32[0] = raw;
    unpackRgbUint32(RGB_SCRATCH_U32[0], out, dst);
    return;
  }
  unpackRgbUint32(raw >>> 0, out, dst);
}

function normalizeRgbChannel(raw: number, type: string): number {
  const scaled = type === "F" && raw <= 1 ? raw : raw / 255;
  return Math.min(1, Math.max(0, Number.isFinite(scaled) ? scaled : 0));
}

function findFieldIndex(fields: readonly string[], candidates: readonly string[]): number {
  const lowered = fields.map((f) => f.toLowerCase());
  for (const name of candidates) {
    const idx = lowered.indexOf(name);
    if (idx >= 0) return idx;
  }
  return -1;
}

export interface FastPcdPositionsResult {
  positions: Float32Array;
  intensities: Float32Array | null;
  nativeRgb: Float32Array | null;
  totalPoints: number;
  renderedPoints: number;
  decimateStride: number;
}

export function parsePcdPositionsFast(
  buffer: ArrayBuffer,
  decimateThreshold: number,
  { maxDecodedBytes = MAX_COMPRESSED_PCD_OUTPUT_BYTES }: { maxDecodedBytes?: number } = {},
): FastPcdPositionsResult | null {
  const bytes = new Uint8Array(buffer);
  const header = parsePcdHeader(bytes);
  if (!header) return null;

  const xi = findFieldIndex(header.fields, ["x"]);
  const yi = findFieldIndex(header.fields, ["y"]);
  const zi = findFieldIndex(header.fields, ["z"]);
  if (xi < 0 || yi < 0 || zi < 0) {
    if (header.dataFormat === "binary_compressed") {
      throw new PcdDecodeError("Compressed PCD is missing x, y, or z");
    }
    return null;
  }
  const compressed =
    header.dataFormat === "binary_compressed"
      ? readCompressedPcd(bytes, header, maxDecodedBytes)
      : null;

  const ii = findFieldIndex(header.fields, ["intensity", "i"]);
  const rgbi = findFieldIndex(header.fields, ["rgb", "rgba"]);
  const ri = rgbi < 0 ? findFieldIndex(header.fields, ["r", "red"]) : -1;
  const gi = rgbi < 0 ? findFieldIndex(header.fields, ["g", "green"]) : -1;
  const bi = rgbi < 0 ? findFieldIndex(header.fields, ["b", "blue"]) : -1;
  const hasSeparateRgb = rgbi < 0 && ri >= 0 && gi >= 0 && bi >= 0;
  const hasRgb = (rgbi >= 0 && header.sizes[rgbi] === 4) || hasSeparateRgb;

  const totalPoints = header.points;
  const stride = totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
  const renderedPoints = stride > 1 ? Math.floor(totalPoints / stride) : totalPoints;
  const positions = new Float32Array(renderedPoints * 3);
  const intensities = ii >= 0 ? new Float32Array(renderedPoints) : null;
  const nativeRgb = hasRgb ? new Float32Array(renderedPoints * 3) : null;
  if (renderedPoints === 0) {
    return {
      positions,
      intensities,
      nativeRgb,
      totalPoints,
      renderedPoints,
      decimateStride: stride,
    };
  }

  if (header.dataFormat === "binary") {
    const offsets: number[] = new Array(header.fields.length);
    let rowStride = 0;
    for (let f = 0; f < header.fields.length; f += 1) {
      offsets[f] = rowStride;
      rowStride += header.sizes[f] * header.counts[f];
    }
    const xOff = offsets[xi];
    const yOff = offsets[yi];
    const zOff = offsets[zi];
    const xType = header.types[xi];
    const yType = header.types[yi];
    const zType = header.types[zi];
    const xSize = header.sizes[xi];
    const ySize = header.sizes[yi];
    const zSize = header.sizes[zi];
    const requiredBytes = header.dataOffset + totalPoints * rowStride;
    if (requiredBytes > buffer.byteLength) return null;

    const allFloat32 =
      xType === "F" && yType === "F" && zType === "F" && xSize === 4 && ySize === 4 && zSize === 4;

    if (
      !intensities &&
      !nativeRgb &&
      allFloat32 &&
      (header.dataOffset & 3) === 0 &&
      (rowStride & 3) === 0 &&
      (xOff & 3) === 0 &&
      (yOff & 3) === 0 &&
      (zOff & 3) === 0
    ) {
      const f32 = new Float32Array(buffer, header.dataOffset, (totalPoints * rowStride) >> 2);
      const stepFloats = (rowStride >> 2) * stride;
      const fx = xOff >> 2;
      const fy = yOff >> 2;
      const fz = zOff >> 2;
      if (stride === 1 && rowStride === 12 && fx === 0 && fy === 1 && fz === 2) {
        positions.set(f32.subarray(0, renderedPoints * 3));
      } else {
        for (let j = 0, src = 0, dst = 0; j < renderedPoints; j += 1, src += stepFloats, dst += 3) {
          positions[dst] = f32[src + fx];
          positions[dst + 1] = f32[src + fy];
          positions[dst + 2] = f32[src + fz];
        }
      }
      return {
        positions,
        intensities,
        nativeRgb,
        totalPoints,
        renderedPoints,
        decimateStride: stride,
      };
    }

    const view = new DataView(buffer, header.dataOffset);
    const stepBytes = rowStride * stride;
    const iOff = ii >= 0 ? offsets[ii] : -1;
    const iType = ii >= 0 ? header.types[ii] : "F";
    const iSize = ii >= 0 ? header.sizes[ii] : 4;
    const rgbOff = rgbi >= 0 ? offsets[rgbi] : -1;
    const rOff = hasSeparateRgb ? offsets[ri] : -1;
    const gOff = hasSeparateRgb ? offsets[gi] : -1;
    const bOff = hasSeparateRgb ? offsets[bi] : -1;
    const rType = hasSeparateRgb ? header.types[ri] : "U";
    const gType = hasSeparateRgb ? header.types[gi] : "U";
    const bType = hasSeparateRgb ? header.types[bi] : "U";
    const rSize = hasSeparateRgb ? header.sizes[ri] : 1;
    const gSize = hasSeparateRgb ? header.sizes[gi] : 1;
    const bSize = hasSeparateRgb ? header.sizes[bi] : 1;

    for (let j = 0, src = 0, dst = 0; j < renderedPoints; j += 1, src += stepBytes, dst += 3) {
      if (allFloat32) {
        positions[dst] = view.getFloat32(src + xOff, true);
        positions[dst + 1] = view.getFloat32(src + yOff, true);
        positions[dst + 2] = view.getFloat32(src + zOff, true);
      } else {
        positions[dst] = readScalar(view, src + xOff, xType, xSize);
        positions[dst + 1] = readScalar(view, src + yOff, yType, ySize);
        positions[dst + 2] = readScalar(view, src + zOff, zType, zSize);
      }
      if (intensities) {
        intensities[j] = readScalar(view, src + iOff, iType, iSize);
      }
      if (nativeRgb) {
        if (rgbOff >= 0) {
          unpackRgbUint32(view.getUint32(src + rgbOff, true), nativeRgb, dst);
        } else {
          nativeRgb[dst] = normalizeRgbChannel(readScalar(view, src + rOff, rType, rSize), rType);
          nativeRgb[dst + 1] = normalizeRgbChannel(
            readScalar(view, src + gOff, gType, gSize),
            gType,
          );
          nativeRgb[dst + 2] = normalizeRgbChannel(
            readScalar(view, src + bOff, bType, bSize),
            bType,
          );
        }
      }
    }
    return {
      positions,
      intensities,
      nativeRgb,
      totalPoints,
      renderedPoints,
      decimateStride: stride,
    };
  }

  if (compressed) {
    const { data: uncompressed, fieldBases, pointSteps } = compressed;

    const xBase = fieldBases[xi];
    const yBase = fieldBases[yi];
    const zBase = fieldBases[zi];
    const xType = header.types[xi];
    const yType = header.types[yi];
    const zType = header.types[zi];
    const xSize = header.sizes[xi];
    const ySize = header.sizes[yi];
    const zSize = header.sizes[zi];
    const allFloat32 =
      xType === "F" && yType === "F" && zType === "F" && xSize === 4 && ySize === 4 && zSize === 4;

    const view = new DataView(
      uncompressed.buffer,
      uncompressed.byteOffset,
      uncompressed.byteLength,
    );
    const xStep = pointSteps[xi];
    const yStep = pointSteps[yi];
    const zStep = pointSteps[zi];
    if (
      allFloat32 &&
      xStep === 4 &&
      yStep === 4 &&
      zStep === 4 &&
      (xBase & 3) === 0 &&
      (yBase & 3) === 0 &&
      (zBase & 3) === 0
    ) {
      const xs = new Float32Array(
        uncompressed.buffer,
        uncompressed.byteOffset + xBase,
        totalPoints,
      );
      const ys = new Float32Array(
        uncompressed.buffer,
        uncompressed.byteOffset + yBase,
        totalPoints,
      );
      const zs = new Float32Array(
        uncompressed.buffer,
        uncompressed.byteOffset + zBase,
        totalPoints,
      );
      for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
        const dst = j * 3;
        positions[dst] = xs[i];
        positions[dst + 1] = ys[i];
        positions[dst + 2] = zs[i];
      }
    } else {
      for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
        const dst = j * 3;
        positions[dst] = readScalar(view, xBase + i * xStep, xType, xSize);
        positions[dst + 1] = readScalar(view, yBase + i * yStep, yType, ySize);
        positions[dst + 2] = readScalar(view, zBase + i * zStep, zType, zSize);
      }
    }

    if (intensities) {
      const iBase = fieldBases[ii];
      const iType = header.types[ii];
      const iSize = header.sizes[ii];
      const iStep = pointSteps[ii];
      for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
        intensities[j] = readScalar(view, iBase + i * iStep, iType, iSize);
      }
    }
    if (nativeRgb) {
      if (rgbi >= 0) {
        const rgbBase = fieldBases[rgbi];
        const rgbStep = pointSteps[rgbi];
        for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
          unpackRgbUint32(view.getUint32(rgbBase + i * rgbStep, true), nativeRgb, j * 3);
        }
      } else {
        const rBase = fieldBases[ri];
        const gBase = fieldBases[gi];
        const bBase = fieldBases[bi];
        const rType = header.types[ri];
        const gType = header.types[gi];
        const bType = header.types[bi];
        const rSize = header.sizes[ri];
        const gSize = header.sizes[gi];
        const bSize = header.sizes[bi];
        const rStep = pointSteps[ri];
        const gStep = pointSteps[gi];
        const bStep = pointSteps[bi];
        for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
          const dst = j * 3;
          nativeRgb[dst] = normalizeRgbChannel(
            readScalar(view, rBase + i * rStep, rType, rSize),
            rType,
          );
          nativeRgb[dst + 1] = normalizeRgbChannel(
            readScalar(view, gBase + i * gStep, gType, gSize),
            gType,
          );
          nativeRgb[dst + 2] = normalizeRgbChannel(
            readScalar(view, bBase + i * bStep, bType, bSize),
            bType,
          );
        }
      }
    }
    return {
      positions,
      intensities,
      nativeRgb,
      totalPoints,
      renderedPoints,
      decimateStride: stride,
    };
  }

  const colIndices: number[] = [];
  let colCursor = 0;
  for (let f = 0; f < header.fields.length; f += 1) {
    colIndices.push(colCursor);
    colCursor += header.counts[f];
  }
  const xCol = colIndices[xi];
  const yCol = colIndices[yi];
  const zCol = colIndices[zi];
  const iCol = ii >= 0 ? colIndices[ii] : -1;
  const rgbCol = rgbi >= 0 ? colIndices[rgbi] : -1;
  const rCol = hasSeparateRgb ? colIndices[ri] : -1;
  const gCol = hasSeparateRgb ? colIndices[gi] : -1;
  const bCol = hasSeparateRgb ? colIndices[bi] : -1;
  const maxNeededCol = Math.max(xCol, yCol, zCol, iCol, rgbCol, rCol, gCol, bCol);

  const len = bytes.length;
  let pos = header.dataOffset;
  let pointIdx = 0;
  let dst = 0;
  let dstPoint = 0;

  while (pos < len && dst < renderedPoints * 3) {
    while (pos < len && bytes[pos] <= 32) pos += 1;
    if (pos >= len) break;
    if (bytes[pos] === 35) {
      while (pos < len && bytes[pos] !== 10) pos += 1;
      continue;
    }

    let lineEnd = pos;
    while (lineEnd < len && bytes[lineEnd] !== 10) lineEnd += 1;

    if (pointIdx % stride === 0) {
      let col = 0;
      let cursor = pos;
      let px = 0;
      let py = 0;
      let pz = 0;
      let pIntensity = 0;
      let pRgb = 0;
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let found = 0;
      while (cursor < lineEnd && col <= maxNeededCol) {
        while (cursor < lineEnd && bytes[cursor] <= 32) cursor += 1;
        if (cursor >= lineEnd) break;
        const tokStart = cursor;
        while (cursor < lineEnd && bytes[cursor] > 32) cursor += 1;
        if (col === xCol) {
          px = parseAsciiFloat(bytes, tokStart, cursor);
          found += 1;
        } else if (col === yCol) {
          py = parseAsciiFloat(bytes, tokStart, cursor);
          found += 1;
        } else if (col === zCol) {
          pz = parseAsciiFloat(bytes, tokStart, cursor);
          found += 1;
        } else if (col === iCol) {
          pIntensity = parseAsciiFloat(bytes, tokStart, cursor);
        } else if (col === rgbCol) {
          pRgb = parseAsciiFloat(bytes, tokStart, cursor);
        } else if (col === rCol) {
          pr = parseAsciiFloat(bytes, tokStart, cursor);
        } else if (col === gCol) {
          pg = parseAsciiFloat(bytes, tokStart, cursor);
        } else if (col === bCol) {
          pb = parseAsciiFloat(bytes, tokStart, cursor);
        }
        col += 1;
      }
      if (found === 3) {
        positions[dst] = px;
        positions[dst + 1] = py;
        positions[dst + 2] = pz;
        if (intensities) {
          intensities[dstPoint] = Number.isFinite(pIntensity) ? pIntensity : 0;
        }
        if (nativeRgb) {
          if (rgbCol >= 0) {
            unpackAsciiRgb(pRgb, header.types[rgbi], nativeRgb, dst);
          } else {
            nativeRgb[dst] = normalizeRgbChannel(pr, header.types[ri]);
            nativeRgb[dst + 1] = normalizeRgbChannel(pg, header.types[gi]);
            nativeRgb[dst + 2] = normalizeRgbChannel(pb, header.types[bi]);
          }
        }
        dst += 3;
        dstPoint += 1;
      }
    }
    pointIdx += 1;
    pos = lineEnd + 1;
  }

  const actualRendered = dstPoint;
  if (actualRendered !== renderedPoints) {
    return {
      positions: positions.subarray(0, dst),
      intensities: intensities ? intensities.subarray(0, actualRendered) : null,
      nativeRgb: nativeRgb ? nativeRgb.subarray(0, dst) : null,
      totalPoints: pointIdx,
      renderedPoints: actualRendered,
      decimateStride: stride,
    };
  }
  return { positions, intensities, nativeRgb, totalPoints, renderedPoints, decimateStride: stride };
}
