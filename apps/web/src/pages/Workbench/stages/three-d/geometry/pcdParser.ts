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

function decompressLzf(src: Uint8Array, expectedLen: number): Uint8Array | null {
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
      let len = ctrl >> 5;
      let ref = outPos - ((ctrl & 0x1f) << 8) - 1;
      if (inPos >= inLen) return null;
      if (len === 7) {
        len += src[inPos++];
        if (inPos >= inLen) return null;
      }
      ref -= src[inPos++];
      len += 2;
      if (ref < 0 || outPos + len > expectedLen) return null;
      for (let i = 0; i < len; i += 1) {
        out[outPos++] = out[ref++];
      }
    }
  }
  return out;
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

export interface FastPcdPositionsResult {
  positions: Float32Array;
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

  const xi = header.fields.indexOf("x");
  const yi = header.fields.indexOf("y");
  const zi = header.fields.indexOf("z");
  if (xi < 0 || yi < 0 || zi < 0) return null;

  const totalPoints = header.points;
  const stride = totalPoints > decimateThreshold ? Math.ceil(totalPoints / decimateThreshold) : 1;
  const renderedPoints = stride > 1 ? Math.floor(totalPoints / stride) : totalPoints;
  const positions = new Float32Array(renderedPoints * 3);
  if (renderedPoints === 0) {
    return { positions, totalPoints, renderedPoints, decimateStride: stride };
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
      return { positions, totalPoints, renderedPoints, decimateStride: stride };
    }

    const view = new DataView(buffer, header.dataOffset);
    const stepBytes = rowStride * stride;
    if (allFloat32) {
      for (let j = 0, src = 0, dst = 0; j < renderedPoints; j += 1, src += stepBytes, dst += 3) {
        positions[dst] = view.getFloat32(src + xOff, true);
        positions[dst + 1] = view.getFloat32(src + yOff, true);
        positions[dst + 2] = view.getFloat32(src + zOff, true);
      }
    } else {
      for (let j = 0, src = 0, dst = 0; j < renderedPoints; j += 1, src += stepBytes, dst += 3) {
        positions[dst] = readScalar(view, src + xOff, xType, xSize);
        positions[dst + 1] = readScalar(view, src + yOff, yType, ySize);
        positions[dst + 2] = readScalar(view, src + zOff, zType, zSize);
      }
    }
    return { positions, totalPoints, renderedPoints, decimateStride: stride };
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

    let fieldBase = 0;
    let xBase = -1;
    let yBase = -1;
    let zBase = -1;
    for (let f = 0; f < header.fields.length; f += 1) {
      if (f === xi) xBase = fieldBase;
      if (f === yi) yBase = fieldBase;
      if (f === zi) zBase = fieldBase;
      fieldBase += header.sizes[f] * header.counts[f] * totalPoints;
    }
    if (xBase < 0 || yBase < 0 || zBase < 0 || fieldBase > uncompressed.byteLength) return null;

    const xType = header.types[xi];
    const yType = header.types[yi];
    const zType = header.types[zi];
    const xSize = header.sizes[xi];
    const ySize = header.sizes[yi];
    const zSize = header.sizes[zi];
    const allFloat32 =
      xType === "F" && yType === "F" && zType === "F" && xSize === 4 && ySize === 4 && zSize === 4;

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
      return { positions, totalPoints, renderedPoints, decimateStride: stride };
    }

    const view = new DataView(
      uncompressed.buffer,
      uncompressed.byteOffset,
      uncompressed.byteLength,
    );
    for (let i = 0, j = 0; j < renderedPoints; i += stride, j += 1) {
      const dst = j * 3;
      positions[dst] = readScalar(view, xBase + i * xSize, xType, xSize);
      positions[dst + 1] = readScalar(view, yBase + i * ySize, yType, ySize);
      positions[dst + 2] = readScalar(view, zBase + i * zSize, zType, zSize);
    }
    return { positions, totalPoints, renderedPoints, decimateStride: stride };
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
  const maxNeededCol = Math.max(xCol, yCol, zCol);

  const len = bytes.length;
  let pos = header.dataOffset;
  let pointIdx = 0;
  let dst = 0;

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
        }
        col += 1;
      }
      if (found === 3) {
        positions[dst] = px;
        positions[dst + 1] = py;
        positions[dst + 2] = pz;
        dst += 3;
      }
    }
    pointIdx += 1;
    pos = lineEnd + 1;
  }

  const actualRendered = dst / 3;
  if (actualRendered !== renderedPoints) {
    return {
      positions: positions.subarray(0, dst),
      totalPoints: pointIdx,
      renderedPoints: actualRendered,
      decimateStride: stride,
    };
  }
  return { positions, totalPoints, renderedPoints, decimateStride: stride };
}
