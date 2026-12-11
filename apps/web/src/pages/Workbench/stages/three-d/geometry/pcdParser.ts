interface PcdHeader {
  dataOffset: number;
  dataFormat: "ascii" | "binary" | "binary_compressed";
  points: number;
  fields: string[];
  sizes: number[];
  types: string[];
  counts: number[];
}

function parsePcdHeader(bytes: Uint8Array): PcdHeader | null {
  const maxHeaderBytes = Math.min(bytes.byteLength, 16_384);
  let lineStart = 0;
  let dataOffset = -1;
  let dataFormat: PcdHeader["dataFormat"] | null = null;
  let points = 0;
  let width = 0;
  let height = 1;
  let fields: string[] = [];
  let sizes: number[] = [];
  let types: string[] = [];
  let counts: number[] = [];

  for (let i = 0; i < maxHeaderBytes; i += 1) {
    if (bytes[i] !== 10 && i !== maxHeaderBytes - 1) continue;
    let lineEnd = bytes[i] === 10 ? i : i + 1;
    if (lineEnd > lineStart && bytes[lineEnd - 1] === 13) lineEnd -= 1;
    if (lineEnd > lineStart && bytes[lineStart] !== 35) {
      let line = "";
      for (let k = lineStart; k < lineEnd; k += 1) line += String.fromCharCode(bytes[k]);
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        const tokens = trimmed.split(/\s+/);
        const key = tokens[0].toUpperCase();
        if (key === "FIELDS") fields = tokens.slice(1);
        else if (key === "SIZE") sizes = tokens.slice(1).map((v) => Number.parseInt(v, 10));
        else if (key === "TYPE") types = tokens.slice(1);
        else if (key === "COUNT") counts = tokens.slice(1).map((v) => Number.parseInt(v, 10));
        else if (key === "WIDTH") width = Number.parseInt(tokens[1] ?? "0", 10);
        else if (key === "HEIGHT") height = Number.parseInt(tokens[1] ?? "1", 10);
        else if (key === "POINTS") points = Number.parseInt(tokens[1] ?? "0", 10);
        else if (key === "DATA") {
          const fmt = (tokens[1] ?? "").toLowerCase();
          if (fmt === "ascii" || fmt === "binary" || fmt === "binary_compressed") {
            dataFormat = fmt;
            dataOffset = i + 1;
            break;
          }
          return null;
        }
      }
    }
    lineStart = i + 1;
  }

  if (!dataFormat || dataOffset < 0 || fields.length === 0) return null;
  if (points <= 0) points = width * height;
  if (!Number.isFinite(points) || points < 0) return null;
  if (counts.length === 0) counts = fields.map(() => 1);
  if (sizes.length !== fields.length || types.length !== fields.length) return null;
  return { dataOffset, dataFormat, points, fields, sizes, types, counts };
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

function decompressLzf(src: Uint8Array, expectedLen: number): Uint8Array | null {
  return decompressPcdLzf(src, expectedLen);
}

function readScalar(view: DataView, byteOffset: number, type: string, size: number): number {
  if (type === "F") {
    return size === 8 ? view.getFloat64(byteOffset, true) : view.getFloat32(byteOffset, true);
  }
  if (type === "I") {
    if (size === 1) return view.getInt8(byteOffset);
    if (size === 2) return view.getInt16(byteOffset, true);
    return view.getInt32(byteOffset, true);
  }
  if (size === 1) return view.getUint8(byteOffset);
  if (size === 2) return view.getUint16(byteOffset, true);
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
): FastPcdPositionsResult | null {
  const bytes = new Uint8Array(buffer);
  const header = parsePcdHeader(bytes);
  if (!header) return null;

  const xi = findFieldIndex(header.fields, ["x"]);
  const yi = findFieldIndex(header.fields, ["y"]);
  const zi = findFieldIndex(header.fields, ["z"]);
  if (xi < 0 || yi < 0 || zi < 0) return null;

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

  if (header.dataFormat === "binary_compressed") {
    if (header.dataOffset + 8 > buffer.byteLength) return null;
    const sizeView = new DataView(buffer, header.dataOffset, 8);
    const compressedSize = sizeView.getUint32(0, true);
    const uncompressedSize = sizeView.getUint32(4, true);
    if (header.dataOffset + 8 + compressedSize > buffer.byteLength) return null;
    const compressed = new Uint8Array(buffer, header.dataOffset + 8, compressedSize);
    const uncompressed = decompressLzf(compressed, uncompressedSize);
    if (!uncompressed) return null;

    const fieldBases = new Array<number>(header.fields.length);
    let fieldBase = 0;
    for (let f = 0; f < header.fields.length; f += 1) {
      fieldBases[f] = fieldBase;
      fieldBase += header.sizes[f] * header.counts[f] * totalPoints;
    }
    if (fieldBase > uncompressed.byteLength) return null;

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
    if (allFloat32 && (xBase & 3) === 0 && (yBase & 3) === 0 && (zBase & 3) === 0) {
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
        positions[dst] = readScalar(view, xBase + i * xSize, xType, xSize);
        positions[dst + 1] = readScalar(view, yBase + i * ySize, yType, ySize);
        positions[dst + 2] = readScalar(view, zBase + i * zSize, zType, zSize);
      }
    }

    if (intensities) {
      const iBase = fieldBases[ii];
      const iType = header.types[ii];
      const iSize = header.sizes[ii];
      for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
        intensities[j] = readScalar(view, iBase + i * iSize, iType, iSize);
      }
    }
    if (nativeRgb) {
      if (rgbi >= 0) {
        const rgbBase = fieldBases[rgbi];
        for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
          unpackRgbUint32(view.getUint32(rgbBase + i * 4, true), nativeRgb, j * 3);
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
        for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
          const dst = j * 3;
          nativeRgb[dst] = normalizeRgbChannel(
            readScalar(view, rBase + i * rSize, rType, rSize),
            rType,
          );
          nativeRgb[dst + 1] = normalizeRgbChannel(
            readScalar(view, gBase + i * gSize, gType, gSize),
            gType,
          );
          nativeRgb[dst + 2] = normalizeRgbChannel(
            readScalar(view, bBase + i * bSize, bType, bSize),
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
