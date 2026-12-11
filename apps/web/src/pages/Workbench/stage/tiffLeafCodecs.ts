export const TIFF_COMPRESSION_NONE = 1;
export const TIFF_COMPRESSION_LZW = 5;
export const TIFF_COMPRESSION_JPEG = 7;
export const TIFF_COMPRESSION_DEFLATE_ADOBE = 8;
export const TIFF_COMPRESSION_DEFLATE_LEGACY = 32946;
export const TIFF_COMPRESSION_ZSTD_GDAL = 34926;
export const TIFF_COMPRESSION_ZSTD = 50000;
export const TIFF_COMPRESSION_WEBP = 50001;

const DEFAULT_MAX_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_EXPLICIT_HUFFMAN_WEIGHTS = 255;
const MAX_HUFFMAN_BITS = 11;
const RAW_LITERAL_HEADER_BYTES = [1, 2, 1, 3];

const LL_BASE = new Int32Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128,
  256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536,
]);
const LL_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12,
  13, 14, 15, 16,
]);

const ML_BASE = new Int32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
  29, 30, 31, 32, 33, 34, 35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
  4099, 8195, 16387, 32771, 65539,
]);
const ML_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
  1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
]);

const LL_DEFAULT_NORM = [
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1,
];
const ML_DEFAULT_NORM = [
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1,
];
const OF_DEFAULT_NORM = [
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
];

interface FseDecodeTable {
  readonly accuracyLog: number;
  readonly symbols: Uint8Array;
  readonly numBits: Uint8Array;
  readonly newStateBase: Int32Array;
}

interface HuffmanDecodeTable {
  readonly maxBits: number;
  readonly symbols: Uint8Array;
  readonly numBits: Uint8Array;
}

function highestBit(value: number): number {
  return 31 - Math.clz32(value);
}

function buildFseTable(norm: readonly number[], accuracyLog: number): FseDecodeTable {
  const tableSize = 1 << accuracyLog;
  const tableMask = tableSize - 1;
  const step = (tableSize >>> 1) + (tableSize >>> 3) + 3;
  const symbols = new Uint8Array(tableSize);
  const numBits = new Uint8Array(tableSize);
  const newStateBase = new Int32Array(tableSize);
  const nextState = new Int32Array(norm.length);

  let highThreshold = tableSize - 1;
  for (let s = 0; s < norm.length; s += 1) {
    if (norm[s] === -1) {
      symbols[highThreshold] = s;
      highThreshold -= 1;
      nextState[s] = 1;
    } else if (norm[s] > 0) {
      nextState[s] = norm[s];
    }
  }

  let pos = 0;
  for (let s = 0; s < norm.length; s += 1) {
    const count = norm[s];
    if (count <= 0) continue;
    for (let i = 0; i < count; i += 1) {
      symbols[pos] = s;
      pos = (pos + step) & tableMask;
      while (pos > highThreshold) {
        pos = (pos + step) & tableMask;
      }
    }
  }
  if (pos !== 0) {
    throw new Error("zstd_corrupt_fse_table");
  }

  for (let i = 0; i < tableSize; i += 1) {
    const sym = symbols[i];
    const st = nextState[sym];
    nextState[sym] = st + 1;
    const nb = accuracyLog - highestBit(st);
    numBits[i] = nb;
    newStateBase[i] = (st << nb) - tableSize;
  }

  return { accuracyLog, symbols, numBits, newStateBase };
}

function buildRleFseTable(symbol: number): FseDecodeTable {
  return {
    accuracyLog: 0,
    symbols: new Uint8Array([symbol]),
    numBits: new Uint8Array([0]),
    newStateBase: new Int32Array([0]),
  };
}

const PREDEFINED_LL_FSE = buildFseTable(LL_DEFAULT_NORM, 6);
const PREDEFINED_ML_FSE = buildFseTable(ML_DEFAULT_NORM, 6);
const PREDEFINED_OF_FSE = buildFseTable(OF_DEFAULT_NORM, 5);

function readFseNormalizedCounts(
  src: Uint8Array,
  startOffset: number,
  endOffset: number,
  maxSymbol: number,
  maxAccuracyLog: number,
): { table: FseDecodeTable; bytesRead: number } {
  let bitPos = 0;
  const totalBits = (endOffset - startOffset) * 8;
  const peekBitsForward = (n: number): number => {
    let val = 0;
    for (let i = 0; i < n && bitPos + i < totalBits; i += 1) {
      const byteIdx = startOffset + ((bitPos + i) >>> 3);
      val |= ((src[byteIdx] >>> ((bitPos + i) & 7)) & 1) << i;
    }
    return val;
  };
  const consumeBits = (n: number): void => {
    if (bitPos + n > totalBits) throw new Error("zstd_fse_header_oob");
    bitPos += n;
  };
  const readBitsForward = (n: number): number => {
    const val = peekBitsForward(n);
    consumeBits(n);
    return val;
  };

  const accuracyLog = readBitsForward(4) + 5;
  if (accuracyLog > maxAccuracyLog) {
    throw new Error("zstd_fse_accuracy_exceeded");
  }

  let remaining = (1 << accuracyLog) + 1;
  let threshold = 1 << accuracyLog;
  let nbBits = accuracyLog + 1;
  const norm: number[] = [];
  let sym = 0;
  let prevZero = false;

  while (remaining > 1 && sym <= maxSymbol) {
    if (prevZero) {
      let twoBits: number;
      do {
        twoBits = readBitsForward(2);
        if (sym + twoBits > maxSymbol) throw new Error("zstd_fse_symbol_limit");
        for (let i = 0; i < twoBits; i += 1) norm.push(0);
        sym += twoBits;
      } while (twoBits === 3);
    }

    const maxVal = 2 * threshold - 1 - remaining;
    const low = peekBitsForward(nbBits - 1);
    let count: number;
    if (low < maxVal) {
      consumeBits(nbBits - 1);
      count = low;
    } else {
      count = readBitsForward(nbBits);
      if (count >= threshold) count -= maxVal;
    }

    count -= 1;
    if (count >= 0) {
      remaining -= count;
    } else {
      remaining -= 1;
    }
    norm.push(count);
    sym += 1;
    prevZero = count === 0;

    while (remaining < threshold) {
      nbBits -= 1;
      threshold >>>= 1;
    }
  }

  if (remaining !== 1) {
    throw new Error("zstd_fse_remaining_mismatch");
  }
  if (norm.includes(1 << accuracyLog)) {
    throw new Error("zstd_fse_singleton_table");
  }

  return {
    table: buildFseTable(norm, accuracyLog),
    bytesRead: (bitPos + 7) >>> 3,
  };
}

class BackwardBitReader {
  private readonly src: Uint8Array;
  private readonly start: number;
  private readonly totalBits: number;
  private bitsConsumed = 0;

  constructor(src: Uint8Array, start: number, end: number) {
    if (end <= start) throw new Error("zstd_empty_bitstream");
    const lastByte = src[end - 1];
    if (lastByte === 0) throw new Error("zstd_corrupt_bitstream_padding");
    this.src = src;
    this.start = start;
    const paddingBits = 8 - highestBit(lastByte);
    this.totalBits = (end - start) * 8 - paddingBits;
  }

  get remaining(): number {
    return this.totalBits - this.bitsConsumed;
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    const rem = this.remaining;
    if (n > rem) throw new Error("zstd_bitstream_oob");
    const val = this.extract(rem - n, n);
    this.bitsConsumed += n;
    return val;
  }

  peekBits(n: number): number {
    if (n === 0) return 0;
    const rem = this.totalBits - this.bitsConsumed;
    if (rem <= 0) return 0;
    if (n > rem) {
      return this.extract(0, rem) << (n - rem);
    }
    return this.extract(rem - n, n);
  }

  consume(n: number): void {
    this.bitsConsumed += n;
  }

  private extract(bitOffset: number, n: number): number {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      const bPos = bitOffset + i;
      const byteIdx = this.start + (bPos >>> 3);
      val |= ((this.src[byteIdx] >>> (bPos & 7)) & 1) << i;
    }
    return val;
  }
}

function buildHuffmanTableFromWeights(weights: Uint8Array): HuffmanDecodeTable {
  let weightSum = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i];
    if (w > 0) {
      weightSum += 1 << (w - 1);
    }
  }
  if (weightSum === 0) throw new Error("zstd_empty_huffman_weights");

  const maxBits = highestBit(weightSum) + 1;
  if (maxBits > MAX_HUFFMAN_BITS) throw new Error("zstd_huffman_accuracy_exceeded");
  const totalWeight = 1 << maxBits;
  const remainder = totalWeight - weightSum;
  if (remainder <= 0 || (remainder & (remainder - 1)) !== 0) {
    throw new Error("zstd_invalid_huffman_remainder");
  }
  const lastWeight = highestBit(remainder) + 1;
  const allWeights = new Uint8Array(weights.length + 1);
  allWeights.set(weights);
  allWeights[weights.length] = lastWeight;

  const rankCount = new Int32Array(maxBits + 1);
  for (let s = 0; s < allWeights.length; s += 1) {
    const w = allWeights[s];
    if (w > 0) rankCount[w] += 1;
  }

  const tableSize = 1 << maxBits;
  const symbols = new Uint8Array(tableSize);
  const numBits = new Uint8Array(tableSize);

  const rankIdx = new Int32Array(maxBits + 1);
  let cur = 0;
  for (let w = 1; w <= maxBits; w += 1) {
    rankIdx[w] = cur;
    cur += rankCount[w] * (1 << (w - 1));
  }

  for (let s = 0; s < allWeights.length; s += 1) {
    const w = allWeights[s];
    if (w === 0) continue;
    const len = maxBits + 1 - w;
    const span = 1 << (w - 1);
    const start = rankIdx[w];
    rankIdx[w] += span;
    symbols.fill(s, start, start + span);
    numBits.fill(len, start, start + span);
  }

  return { maxBits, symbols, numBits };
}

function readHuffmanTree(
  src: Uint8Array,
  offset: number,
  sectionEnd: number,
): { table: HuffmanDecodeTable; bytesRead: number } {
  if (offset >= sectionEnd) throw new Error("zstd_huf_header_oob");
  const headerByte = src[offset];
  if (headerByte >= 128) {
    const numWeights = headerByte - 127;
    const bytesNeeded = (numWeights + 1) >>> 1;
    if (offset + 1 + bytesNeeded > sectionEnd) throw new Error("zstd_huf_direct_oob");
    const weights = new Uint8Array(numWeights);
    for (let i = 0; i < numWeights; i += 1) {
      const b = src[offset + 1 + (i >>> 1)];
      weights[i] = (i & 1) === 0 ? b >>> 4 : b & 0x0f;
    }
    return {
      table: buildHuffmanTableFromWeights(weights),
      bytesRead: 1 + bytesNeeded,
    };
  }

  const streamEnd = offset + 1 + headerByte;
  if (streamEnd > sectionEnd) throw new Error("zstd_huf_fse_oob");
  const { table: fse, bytesRead } = readFseNormalizedCounts(
    src,
    offset + 1,
    streamEnd,
    MAX_HUFFMAN_BITS,
    6,
  );
  const br = new BackwardBitReader(src, offset + 1 + bytesRead, streamEnd);

  let state = br.readBits(fse.accuracyLog);
  let otherState = br.readBits(fse.accuracyLog);
  const weights = new Uint8Array(MAX_EXPLICIT_HUFFMAN_WEIGHTS);

  for (let i = 0; i < weights.length - 1; i += 1) {
    weights[i] = fse.symbols[state];
    const bits = fse.numBits[state];
    if (br.remaining < bits) {
      weights[i + 1] = fse.symbols[otherState];
      return {
        table: buildHuffmanTableFromWeights(weights.subarray(0, i + 2)),
        bytesRead: 1 + headerByte,
      };
    }
    const nextState = fse.newStateBase[state] + br.readBits(bits);
    state = otherState;
    otherState = nextState;
  }
  throw new Error("zstd_huffman_weight_limit");
}

function decodeHuffmanStream(
  huf: HuffmanDecodeTable,
  src: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  outOffset: number,
  expectedLen: number,
): void {
  const br = new BackwardBitReader(src, start, end);
  const maxBits = huf.maxBits;
  let written = 0;
  while (written < expectedLen && br.remaining > 0) {
    const idx = br.peekBits(maxBits);
    const bits = huf.numBits[idx];
    if (bits === 0 || bits > br.remaining) throw new Error("zstd_huf_bitstream_oob");
    out[outOffset + written] = huf.symbols[idx];
    br.consume(bits);
    written += 1;
  }
  if (written !== expectedLen) {
    throw new Error(`zstd_huf_regen_mismatch_${written}_${expectedLen}`);
  }
}

export function decompressZstdBytes(
  src: Uint8Array,
  maxOutputBytes = DEFAULT_MAX_DECODED_BYTES,
): Uint8Array {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new Error("zstd_invalid_output_limit");
  }

  let pos = 0;
  let output = new Uint8Array(0);
  let outPos = 0;

  while (pos < src.length) {
    if (pos + 4 > src.length) throw new Error("zstd_truncated_magic");
    const magic =
      (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
    pos += 4;

    if ((magic & 0xfffffff0) >>> 0 === 0x184d2a50) {
      if (pos + 4 > src.length) throw new Error("zstd_truncated_skippable");
      const skipSize =
        (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
      pos += 4 + skipSize;
      continue;
    }

    if (magic !== 0xfd2fb528) {
      throw new Error(`zstd_invalid_magic_0x${magic.toString(16)}`);
    }

    if (pos >= src.length) throw new Error("zstd_truncated_fhd");
    const fhd = src[pos++];
    const fcsFlag = fhd >>> 6;
    const singleSegment = ((fhd >>> 5) & 1) !== 0;
    const hasChecksum = ((fhd >>> 2) & 1) !== 0;
    const dictIdFlag = fhd & 3;

    if (!singleSegment) {
      if (pos >= src.length) throw new Error("zstd_truncated_window_desc");
      pos += 1;
    }

    const dictBytes = [0, 1, 2, 4][dictIdFlag];
    if (dictBytes > 0) {
      if (pos + dictBytes > src.length) throw new Error("zstd_truncated_dict_id");
      let dictId = 0;
      for (let i = 0; i < dictBytes; i += 1) dictId |= src[pos + i] << (i * 8);
      pos += dictBytes;
      if (dictId !== 0) throw new Error("zstd_external_dictionary_unsupported");
    }

    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag;
    let frameContentSize = -1;
    if (fcsBytes > 0) {
      if (pos + fcsBytes > src.length) throw new Error("zstd_truncated_fcs");
      if (fcsBytes === 1) {
        frameContentSize = src[pos];
      } else if (fcsBytes === 2) {
        frameContentSize = (src[pos] | (src[pos + 1] << 8)) + 256;
      } else if (fcsBytes === 4) {
        frameContentSize =
          (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
      } else {
        const lo =
          (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
        const hi =
          (src[pos + 4] | (src[pos + 5] << 8) | (src[pos + 6] << 16) | (src[pos + 7] << 24)) >>> 0;
        frameContentSize = hi * 4294967296 + lo;
      }
      pos += fcsBytes;
    }

    const frameStart = outPos;
    if (frameContentSize > maxOutputBytes - frameStart) {
      throw new Error("zstd_output_limit_exceeded");
    }
    const frameEnd = frameContentSize < 0 ? maxOutputBytes : frameStart + frameContentSize;
    const checkOut = (need: number): void => {
      if (need > frameEnd - outPos) throw new Error("zstd_output_limit_exceeded");
    };
    const ensureOut = (need: number): void => {
      checkOut(need);
      const required = outPos + need;
      if (required <= output.length) return;
      const next = new Uint8Array(Math.min(maxOutputBytes, Math.max(output.length * 2, required)));
      next.set(output.subarray(0, outPos));
      output = next;
    };
    if (frameContentSize >= 0) ensureOut(frameContentSize);

    const rep: [number, number, number] = [1, 4, 8];
    let hufTable: HuffmanDecodeTable | null = null;
    let llFse: FseDecodeTable | null = null;
    let ofFse: FseDecodeTable | null = null;
    let mlFse: FseDecodeTable | null = null;

    let lastBlock = false;
    while (!lastBlock) {
      if (pos + 3 > src.length) throw new Error("zstd_truncated_block_header");
      const bh = src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16);
      pos += 3;
      lastBlock = (bh & 1) !== 0;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;

      if (blockType === 0) {
        if (pos + blockSize > src.length) throw new Error("zstd_raw_block_oob");
        ensureOut(blockSize);
        output.set(src.subarray(pos, pos + blockSize), outPos);
        outPos += blockSize;
        pos += blockSize;
      } else if (blockType === 1) {
        if (pos + 1 > src.length) throw new Error("zstd_rle_block_oob");
        const byteVal = src[pos++];
        ensureOut(blockSize);
        output.fill(byteVal, outPos, outPos + blockSize);
        outPos += blockSize;
      } else if (blockType === 2) {
        const blockEnd = pos + blockSize;
        if (blockEnd > src.length) throw new Error("zstd_compressed_block_oob");
        let bPos = pos;

        const litHeader0 = src[bPos];
        const litType = litHeader0 & 3;
        const sizeFormat = (litHeader0 >>> 2) & 3;
        const litHeaderBytes =
          litType < 2 ? RAW_LITERAL_HEADER_BYTES[sizeFormat] : Math.max(3, sizeFormat + 2);
        if (bPos + litHeaderBytes > blockEnd) throw new Error("zstd_literal_header_oob");
        let literals: Uint8Array;

        if (litType === 0 || litType === 1) {
          let regenSize: number;
          if (sizeFormat === 0 || sizeFormat === 2) {
            regenSize = litHeader0 >>> 3;
            bPos += 1;
          } else if (sizeFormat === 1) {
            regenSize = (litHeader0 >>> 4) | (src[bPos + 1] << 4);
            bPos += 2;
          } else {
            regenSize = (litHeader0 >>> 4) | (src[bPos + 1] << 4) | (src[bPos + 2] << 12);
            bPos += 3;
          }
          checkOut(regenSize);
          if (bPos + (litType === 0 ? regenSize : 1) > blockEnd) {
            throw new Error("zstd_literal_section_oob");
          }
          if (litType === 0) {
            literals = src.subarray(bPos, bPos + regenSize);
            bPos += regenSize;
          } else {
            literals = new Uint8Array(regenSize);
            literals.fill(src[bPos++]);
          }
        } else {
          let numStreams = 4;
          let regenSize: number;
          let compSize: number;
          if (sizeFormat === 0) {
            numStreams = 1;
            const h = src[bPos] | (src[bPos + 1] << 8) | (src[bPos + 2] << 16);
            regenSize = (h >>> 4) & 0x3ff;
            compSize = (h >>> 14) & 0x3ff;
            bPos += 3;
          } else if (sizeFormat === 1) {
            const h = src[bPos] | (src[bPos + 1] << 8) | (src[bPos + 2] << 16);
            regenSize = (h >>> 4) & 0x3ff;
            compSize = (h >>> 14) & 0x3ff;
            bPos += 3;
          } else if (sizeFormat === 2) {
            const h =
              (src[bPos] | (src[bPos + 1] << 8) | (src[bPos + 2] << 16) | (src[bPos + 3] << 24)) >>>
              0;
            regenSize = (h >>> 4) & 0x3fff;
            compSize = (h >>> 18) & 0x3fff;
            bPos += 4;
          } else {
            const lo =
              (src[bPos] | (src[bPos + 1] << 8) | (src[bPos + 2] << 16) | (src[bPos + 3] << 24)) >>>
              0;
            const hi = src[bPos + 4];
            regenSize = (lo >>> 4) & 0x3ffff;
            compSize = ((lo >>> 22) | (hi << 10)) & 0x3ffff;
            bPos += 5;
          }

          checkOut(regenSize);
          const litSectionEnd = bPos + compSize;
          if (litSectionEnd > blockEnd) throw new Error("zstd_literal_section_oob");
          if (litType === 2) {
            const parsedHuf = readHuffmanTree(src, bPos, litSectionEnd);
            hufTable = parsedHuf.table;
            bPos += parsedHuf.bytesRead;
          } else if (!hufTable) {
            throw new Error("zstd_treeless_literals_without_table");
          }

          literals = new Uint8Array(regenSize);
          if (numStreams === 1) {
            decodeHuffmanStream(hufTable, src, bPos, litSectionEnd, literals, 0, regenSize);
          } else {
            if (bPos + 6 > litSectionEnd) throw new Error("zstd_huf_jump_table_oob");
            const s1 = src[bPos] | (src[bPos + 1] << 8);
            const s2 = src[bPos + 2] | (src[bPos + 3] << 8);
            const s3 = src[bPos + 4] | (src[bPos + 5] << 8);
            bPos += 6;
            const chunkLen = (regenSize + 3) >>> 2;
            const lastLen = regenSize - chunkLen * 3;
            const p1 = bPos;
            const p2 = p1 + s1;
            const p3 = p2 + s2;
            const p4 = p3 + s3;
            if (p4 >= litSectionEnd || lastLen < 0) throw new Error("zstd_huf_stream_oob");
            decodeHuffmanStream(hufTable, src, p1, p2, literals, 0, chunkLen);
            decodeHuffmanStream(hufTable, src, p2, p3, literals, chunkLen, chunkLen);
            decodeHuffmanStream(hufTable, src, p3, p4, literals, chunkLen * 2, chunkLen);
            decodeHuffmanStream(hufTable, src, p4, litSectionEnd, literals, chunkLen * 3, lastLen);
          }
          bPos = litSectionEnd;
        }

        if (bPos >= blockEnd) throw new Error("zstd_sequence_header_oob");
        const seq0 = src[bPos++];
        let numSeq: number;
        if (seq0 === 0) {
          numSeq = 0;
        } else if (seq0 < 128) {
          numSeq = seq0;
        } else if (seq0 < 255) {
          if (bPos >= blockEnd) throw new Error("zstd_sequence_header_oob");
          numSeq = ((seq0 - 128) << 8) + src[bPos++];
        } else {
          if (bPos + 2 > blockEnd) throw new Error("zstd_sequence_header_oob");
          numSeq = src[bPos] + (src[bPos + 1] << 8) + 0x7f00;
          bPos += 2;
        }

        let litCursor = 0;
        if (numSeq > 0) {
          if (bPos >= blockEnd) throw new Error("zstd_sequence_header_oob");
          const modes = src[bPos++];
          const llMode = (modes >>> 6) & 3;
          const ofMode = (modes >>> 4) & 3;
          const mlMode = (modes >>> 2) & 3;

          const resolveSeqTable = (
            mode: number,
            predefined: FseDecodeTable,
            prev: FseDecodeTable | null,
            maxSym: number,
            maxLog: number,
          ): FseDecodeTable => {
            if (mode === 0) return predefined;
            if (mode === 1) {
              if (bPos >= blockEnd || src[bPos] > maxSym)
                throw new Error("zstd_invalid_rle_symbol");
              return buildRleFseTable(src[bPos++]);
            }
            if (mode === 2) {
              const parsed = readFseNormalizedCounts(src, bPos, blockEnd, maxSym, maxLog);
              bPos += parsed.bytesRead;
              return parsed.table;
            }
            if (!prev) throw new Error("zstd_repeat_fse_without_prev");
            return prev;
          };

          llFse = resolveSeqTable(llMode, PREDEFINED_LL_FSE, llFse, 35, 9);
          ofFse = resolveSeqTable(ofMode, PREDEFINED_OF_FSE, ofFse, 31, 8);
          mlFse = resolveSeqTable(mlMode, PREDEFINED_ML_FSE, mlFse, 52, 9);

          const br = new BackwardBitReader(src, bPos, blockEnd);
          let llState = br.readBits(llFse.accuracyLog);
          let ofState = br.readBits(ofFse.accuracyLog);
          let mlState = br.readBits(mlFse.accuracyLog);

          for (let s = 0; s < numSeq; s += 1) {
            const llCode = llFse.symbols[llState];
            const ofCode = ofFse.symbols[ofState];
            const mlCode = mlFse.symbols[mlState];

            const ofExtra = br.readBits(ofCode);
            const offsetVal = 2 ** ofCode + ofExtra;
            const matchLength = ML_BASE[mlCode] + br.readBits(ML_BITS[mlCode]);
            const litLength = LL_BASE[llCode] + br.readBits(LL_BITS[llCode]);

            if (s < numSeq - 1) {
              llState = llFse.newStateBase[llState] + br.readBits(llFse.numBits[llState]);
              mlState = mlFse.newStateBase[mlState] + br.readBits(mlFse.numBits[mlState]);
              ofState = ofFse.newStateBase[ofState] + br.readBits(ofFse.numBits[ofState]);
            }

            let offset: number;
            if (offsetVal > 3) {
              offset = offsetVal - 3;
              rep[2] = rep[1];
              rep[1] = rep[0];
              rep[0] = offset;
            } else {
              const rIdx = offsetVal - (litLength === 0 ? 0 : 1);
              if (rIdx === 3) {
                offset = rep[0] - 1;
                rep[2] = rep[1];
                rep[1] = rep[0];
                rep[0] = offset;
              } else {
                offset = rep[rIdx];
                if (rIdx === 2) {
                  rep[2] = rep[1];
                  rep[1] = rep[0];
                  rep[0] = offset;
                } else if (rIdx === 1) {
                  rep[1] = rep[0];
                  rep[0] = offset;
                }
              }
            }

            if (litLength > literals.length - litCursor) {
              throw new Error("zstd_sequence_literals_oob");
            }
            ensureOut(litLength + matchLength);
            if (litLength > 0) {
              output.set(literals.subarray(litCursor, litCursor + litLength), outPos);
              litCursor += litLength;
              outPos += litLength;
            }

            const frameWritten = outPos - frameStart;
            if (offset > frameWritten || offset <= 0) {
              throw new Error(`zstd_invalid_match_offset_${offset}_${frameWritten}`);
            }
            let refPos = outPos - offset;
            if (offset >= matchLength) {
              output.copyWithin(outPos, refPos, refPos + matchLength);
              outPos += matchLength;
            } else {
              for (let m = 0; m < matchLength; m += 1) {
                output[outPos++] = output[refPos++];
              }
            }
          }
        }

        const tailLiterals = literals.length - litCursor;
        if (tailLiterals > 0) {
          ensureOut(tailLiterals);
          output.set(literals.subarray(litCursor), outPos);
          outPos += tailLiterals;
        }
        pos = blockEnd;
      } else {
        throw new Error("zstd_reserved_block_type");
      }
    }

    if (hasChecksum) {
      if (pos + 4 > src.length) throw new Error("zstd_truncated_checksum");
      pos += 4;
    }

    const frameWritten = outPos - frameStart;
    if (frameContentSize >= 0 && frameWritten !== frameContentSize) {
      throw new Error(`zstd_content_size_mismatch_${frameWritten}_${frameContentSize}`);
    }
  }

  return output.subarray(0, outPos);
}

export function compressTiffLzw(input: Uint8Array): Uint8Array {
  const CLEAR = 256;
  const EOI = 257;
  const out: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;
  const emit = (code: number, width: number): void => {
    bitBuf = (bitBuf << width) | (code & ((1 << width) - 1));
    bitCount += width;
    while (bitCount >= 8) {
      bitCount -= 8;
      out.push((bitBuf >>> bitCount) & 0xff);
    }
  };

  let dict = new Map<number, number>();
  let nextCode = 258;
  let codeBits = 9;
  const reset = (): void => {
    dict = new Map();
    nextCode = 258;
    codeBits = 9;
  };

  emit(CLEAR, codeBits);
  if (input.length === 0) {
    emit(EOI, codeBits);
    if (bitCount > 0) out.push((bitBuf << (8 - bitCount)) & 0xff);
    return Uint8Array.from(out);
  }

  let prefix = input[0];
  for (let i = 1; i < input.length; i += 1) {
    const c = input[i];
    const key = (prefix << 8) | c;
    const hit = dict.get(key);
    if (hit !== undefined) {
      prefix = hit;
    } else {
      emit(prefix, codeBits);
      dict.set(key, nextCode);
      nextCode += 1;
      if (nextCode === 512) codeBits = 10;
      else if (nextCode === 1024) codeBits = 11;
      else if (nextCode === 2048) codeBits = 12;
      else if (nextCode >= 4095) {
        emit(CLEAR, codeBits);
        reset();
      }
      prefix = c;
    }
  }
  emit(prefix, codeBits);
  emit(EOI, codeBits);
  if (bitCount > 0) out.push((bitBuf << (8 - bitCount)) & 0xff);
  return Uint8Array.from(out);
}

export function decompressTiffLzw(
  src: Uint8Array,
  maxOutputBytes = DEFAULT_MAX_DECODED_BYTES,
): Uint8Array {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new Error("tiff_lzw_invalid_output_limit");
  }

  const CLEAR = 256;
  const EOI = 257;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const length = new Int32Array(4096);
  const firstChar = new Uint8Array(4096);
  for (let i = 0; i < 256; i += 1) {
    prefix[i] = -1;
    suffix[i] = i;
    length[i] = 1;
    firstChar[i] = i;
  }

  let out = new Uint8Array(Math.min(maxOutputBytes, Math.max(4096, src.length * 3)));
  let outPos = 0;
  const ensureOut = (need: number): void => {
    const required = outPos + need;
    if (required > maxOutputBytes) throw new Error("tiff_lzw_output_limit_exceeded");
    if (required <= out.length) return;
    const next = new Uint8Array(Math.min(maxOutputBytes, Math.max(out.length * 2, required)));
    next.set(out.subarray(0, outPos));
    out = next;
  };

  let bitPos = 0;
  const totalBits = src.length * 8;
  let codeBits = 9;
  let nextCode = 258;
  let oldCode = -1;

  const readCode = (): number => {
    if (bitPos + codeBits > totalBits) return EOI;
    let val = 0;
    for (let i = 0; i < codeBits; i += 1) {
      const bp = bitPos + i;
      val = (val << 1) | ((src[bp >>> 3] >>> (7 - (bp & 7))) & 1);
    }
    bitPos += codeBits;
    return val;
  };

  const emitString = (code: number): void => {
    const len = length[code];
    ensureOut(len);
    let cur = code;
    for (let k = len - 1; k >= 0; k -= 1) {
      out[outPos + k] = suffix[cur];
      cur = prefix[cur];
    }
    outPos += len;
  };

  while (true) {
    const code = readCode();
    if (code === EOI) break;
    if (code === CLEAR) {
      codeBits = 9;
      nextCode = 258;
      oldCode = -1;
      continue;
    }
    if (oldCode === -1) {
      if (code >= 256) throw new Error("tiff_lzw_invalid_initial_code");
      ensureOut(1);
      out[outPos++] = code;
      oldCode = code;
      continue;
    }

    let firstByte: number;
    if (code < nextCode) {
      firstByte = firstChar[code];
      emitString(code);
    } else if (code === nextCode) {
      firstByte = firstChar[oldCode];
      emitString(oldCode);
      ensureOut(1);
      out[outPos++] = firstByte;
    } else {
      throw new Error(`tiff_lzw_corrupt_code_${code}_${nextCode}`);
    }

    if (nextCode < 4096) {
      prefix[nextCode] = oldCode;
      suffix[nextCode] = firstByte;
      length[nextCode] = length[oldCode] + 1;
      firstChar[nextCode] = firstChar[oldCode];
      nextCode += 1;
      if (nextCode === 511 && codeBits === 9) codeBits = 10;
      else if (nextCode === 1023 && codeBits === 10) codeBits = 11;
      else if (nextCode === 2047 && codeBits === 11) codeBits = 12;
    }
    oldCode = code;
  }

  return out.subarray(0, outPos);
}

export function applyTiffPredictorDecode(
  rawBytes: Uint8Array,
  tileWidth: number,
  tileHeight: number,
  samplesPerPixel: number,
  bitsPerSample: number,
  predictor: number,
  littleEndian: boolean,
): Uint8Array {
  if (predictor <= 1) return rawBytes;
  const bytesPerSample = Math.max(1, bitsPerSample >>> 3);
  const rowBytes = tileWidth * samplesPerPixel * bytesPerSample;
  if (rowBytes <= 0 || rawBytes.byteLength < rowBytes * tileHeight) {
    return rawBytes;
  }
  const out = new Uint8Array(rawBytes.byteLength);
  out.set(rawBytes);

  if (predictor === 2) {
    if (bitsPerSample === 8) {
      const stride = samplesPerPixel;
      for (let y = 0; y < tileHeight; y += 1) {
        const rowBase = y * rowBytes;
        for (let i = stride; i < rowBytes; i += 1) {
          out[rowBase + i] = (out[rowBase + i] + out[rowBase + i - stride]) & 0xff;
        }
      }
      return out;
    }
    if (bitsPerSample === 16) {
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const rowSamples = tileWidth * samplesPerPixel;
      for (let y = 0; y < tileHeight; y += 1) {
        const rowBase = y * rowBytes;
        for (let s = samplesPerPixel; s < rowSamples; s += 1) {
          const curOff = rowBase + s * 2;
          const prevOff = rowBase + (s - samplesPerPixel) * 2;
          const sum =
            (view.getUint16(curOff, littleEndian) + view.getUint16(prevOff, littleEndian)) & 0xffff;
          view.setUint16(curOff, sum, littleEndian);
        }
      }
      return out;
    }
    return out;
  }

  if (predictor === 3) {
    const stride = samplesPerPixel;
    const rowTemp = new Uint8Array(rowBytes);
    const samplesPerRow = tileWidth * samplesPerPixel;
    for (let y = 0; y < tileHeight; y += 1) {
      const rowBase = y * rowBytes;
      for (let i = stride; i < rowBytes; i += 1) {
        out[rowBase + i] = (out[rowBase + i] + out[rowBase + i - stride]) & 0xff;
      }
      rowTemp.set(out.subarray(rowBase, rowBase + rowBytes));
      for (let s = 0; s < samplesPerRow; s += 1) {
        for (let b = 0; b < bytesPerSample; b += 1) {
          const srcByte = rowTemp[b * samplesPerRow + s];
          const dstByteIdx = littleEndian ? bytesPerSample - 1 - b : b;
          out[rowBase + s * bytesPerSample + dstByteIdx] = srcByte;
        }
      }
    }
  }

  return out;
}

export function decompressTiffLeafTileBytes(
  compressedBytes: Uint8Array,
  compression: number,
  maxOutputBytes?: number,
): Uint8Array {
  if (compression === TIFF_COMPRESSION_LZW) {
    return decompressTiffLzw(compressedBytes, maxOutputBytes);
  }
  if (compression === TIFF_COMPRESSION_ZSTD || compression === TIFF_COMPRESSION_ZSTD_GDAL) {
    return decompressZstdBytes(compressedBytes, maxOutputBytes);
  }
  throw new Error(`tiff_unsupported_compression_${compression}`);
}
