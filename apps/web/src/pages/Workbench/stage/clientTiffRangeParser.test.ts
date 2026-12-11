import { describe, expect, it } from "vitest";
import {
  buildManifestFromTiffPyramid,
  parseTiledTiffHeader,
  unpackTiffRawTileToRgba,
  type HttpRangeReader,
} from "./clientTiffRangeParser";
import {
  applyTiffPredictorDecode,
  compressTiffLzw,
  decompressTiffLeafTileBytes,
  TIFF_COMPRESSION_LZW,
  TIFF_COMPRESSION_ZSTD,
  TIFF_COMPRESSION_ZSTD_GDAL,
} from "./tiffLeafCodecs";

function buildSyntheticClassicTiledTiff(): Uint8Array {
  const buf = new ArrayBuffer(512);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);

  const ifdStart = 8;
  const entries: Array<[number, number, number, number]> = [
    [256, 4, 1, 512],
    [257, 4, 1, 256],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [277, 3, 1, 3],
    [322, 4, 1, 256],
    [323, 4, 1, 256],
    [324, 4, 2, 200],
    [325, 4, 2, 216],
  ];

  view.setUint16(ifdStart, entries.length, true);
  let pos = ifdStart + 2;
  for (const [tag, type, count, val] of entries) {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, type, true);
    view.setUint32(pos + 4, count, true);
    if (type === 3 && count === 1) {
      view.setUint16(pos + 8, val, true);
    } else {
      view.setUint32(pos + 8, val, true);
    }
    pos += 12;
  }
  view.setUint32(pos, 0, true);

  view.setUint32(200, 300, true);
  view.setUint32(204, 340, true);
  view.setUint32(216, 12, true);
  view.setUint32(220, 12, true);
  bytes.set([10, 20, 30, 40, 50, 60], 300);

  return bytes;
}

function buildSyntheticBigTiff(): Uint8Array {
  const buf = new ArrayBuffer(512);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 43, true);
  view.setUint16(4, 8, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, 16, true);
  view.setUint32(12, 0, true);

  const ifdStart = 16;
  const entries: Array<[number, number, number, number]> = [
    [256, 4, 1, 256],
    [257, 4, 1, 256],
    [258, 3, 1, 8],
    [259, 3, 1, 1],
    [277, 3, 1, 1],
    [322, 4, 1, 256],
    [323, 4, 1, 256],
    [324, 16, 1, 400],
    [325, 16, 1, 16],
  ];

  view.setUint32(ifdStart, entries.length, true);
  view.setUint32(ifdStart + 4, 0, true);
  let pos = ifdStart + 8;
  for (const [tag, type, count, val] of entries) {
    view.setUint16(pos, tag, true);
    view.setUint16(pos + 2, type, true);
    view.setUint32(pos + 4, count, true);
    view.setUint32(pos + 8, 0, true);
    if (type === 3) {
      view.setUint16(pos + 12, val, true);
    } else {
      view.setUint32(pos + 12, val, true);
      view.setUint32(pos + 16, 0, true);
    }
    pos += 20;
  }
  view.setUint32(pos, 0, true);
  view.setUint32(pos + 4, 0, true);
  return bytes;
}

function makeSliceReader(data: Uint8Array): { reader: HttpRangeReader; calls: number } {
  const state = {
    calls: 0,
    reader: async (offset: number, length: number) => {
      state.calls += 1;
      return data.slice(offset, Math.min(data.byteLength, offset + length));
    },
  };
  return state;
}

describe("clientTiffRangeParser", () => {
  it("parses Classic tiled TIFF via minimal range reads and builds pyramid manifest", async () => {
    const tiff = buildSyntheticClassicTiledTiff();
    const { reader } = makeSliceReader(tiff);
    const parsed = await parseTiledTiffHeader(reader);
    expect(parsed).not.toBeNull();
    expect(parsed?.isBigTiff).toBe(false);
    expect(parsed?.levels).toHaveLength(1);
    expect(parsed?.levels[0]).toMatchObject({
      width: 512,
      height: 256,
      tileWidth: 256,
      tileHeight: 256,
      tilesX: 2,
      tilesY: 1,
      tileOffsets: [300, 340],
      tileByteCounts: [12, 12],
    });

    const manifest = buildManifestFromTiffPyramid(parsed!, "fp-1");
    expect(manifest.schema).toBe("aap-image-pyramid/v1");
    expect(manifest.width).toBe(512);
    expect(manifest.tileSize).toBe(256);
    expect(manifest.levels[0]).toMatchObject({ level: 0, columns: 2, rows: 1, scaleFactor: 1 });
  });

  it("parses 64-bit BigTIFF headers and unpacks RGB & 16-bit grayscale tiles", async () => {
    const bigTiff = buildSyntheticBigTiff();
    const { reader } = makeSliceReader(bigTiff);
    const parsed = await parseTiledTiffHeader(reader);
    expect(parsed?.isBigTiff).toBe(true);
    expect(parsed?.levels[0].tileOffsets).toEqual([400]);
    expect(parsed?.levels[0].tileByteCounts).toEqual([16]);

    const rgb = unpackTiffRawTileToRgba(new Uint8Array([10, 20, 30, 40, 50, 60]), 2, 1, 3, 8, true);
    expect(Array.from(rgb)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);

    const u16 = new Uint8Array(4);
    new DataView(u16.buffer).setUint16(0, 0x8000, true);
    new DataView(u16.buffer).setUint16(2, 0xff00, true);
    const gray16 = unpackTiffRawTileToRgba(u16, 2, 1, 1, 16, true);
    expect(Array.from(gray16)).toEqual([128, 128, 128, 255, 255, 255, 255, 255]);
  });

  it("decodes TIFF LZW tiles with 8-bit and 16-bit horizontal differencing predictors", () => {
    const rawRgb = new Uint8Array(64 * 64 * 3);
    for (let y = 0; y < 64; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const idx = (y * 64 + x) * 3;
        rawRgb[idx] = (x * 4 + y * 2) & 0xff;
        rawRgb[idx + 1] = ((x ^ y) * 5) & 0xff;
        rawRgb[idx + 2] = (200 - x + y) & 0xff;
      }
    }

    const diffedRgb = new Uint8Array(rawRgb.length);
    const rowBytes = 64 * 3;
    for (let y = 0; y < 64; y += 1) {
      const base = y * rowBytes;
      diffedRgb[base] = rawRgb[base];
      diffedRgb[base + 1] = rawRgb[base + 1];
      diffedRgb[base + 2] = rawRgb[base + 2];
      for (let i = 3; i < rowBytes; i += 1) {
        diffedRgb[base + i] = (rawRgb[base + i] - rawRgb[base + i - 3]) & 0xff;
      }
    }

    const lzwCompressed = compressTiffLzw(diffedRgb);
    expect(() =>
      decompressTiffLeafTileBytes(lzwCompressed, TIFF_COMPRESSION_LZW, diffedRgb.length - 1),
    ).toThrow("tiff_lzw_output_limit_exceeded");
    const lzwUnpacked = decompressTiffLeafTileBytes(
      lzwCompressed,
      TIFF_COMPRESSION_LZW,
      diffedRgb.length,
    );
    const restoredRgb = applyTiffPredictorDecode(lzwUnpacked, 64, 64, 3, 8, 2, true);
    expect(Array.from(restoredRgb)).toEqual(Array.from(rawRgb));

    const rawU16 = new Uint8Array(16 * 8 * 2);
    const rawView = new DataView(rawU16.buffer);
    for (let i = 0; i < 16 * 8; i += 1) {
      rawView.setUint16(i * 2, (1000 + i * 37) & 0xffff, true);
    }
    const diffedU16 = new Uint8Array(rawU16.length);
    const diffView = new DataView(diffedU16.buffer);
    for (let y = 0; y < 8; y += 1) {
      const rowSampleBase = y * 16;
      diffView.setUint16(rowSampleBase * 2, rawView.getUint16(rowSampleBase * 2, true), true);
      for (let x = 1; x < 16; x += 1) {
        const cur = rawView.getUint16((rowSampleBase + x) * 2, true);
        const prev = rawView.getUint16((rowSampleBase + x - 1) * 2, true);
        diffView.setUint16((rowSampleBase + x) * 2, (cur - prev) & 0xffff, true);
      }
    }
    const restoredU16 = applyTiffPredictorDecode(
      decompressTiffLeafTileBytes(compressTiffLzw(diffedU16), TIFF_COMPRESSION_LZW),
      16,
      8,
      1,
      16,
      2,
      true,
    );
    expect(Array.from(restoredU16)).toEqual(Array.from(rawU16));
  });

  it("decodes RFC 8878 Zstandard compressed TIFF tiles produced by libzstd", () => {
    const zstdFixtureB64 =
      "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";
    const zstdBytes = Uint8Array.from(Buffer.from(zstdFixtureB64, "base64"));
    const expected = new Uint8Array(64 * 64 * 3);
    for (let i = 0; i < expected.length; i += 1) {
      expected[i] = ((i * 17) ^ ((i >>> 5) * 13)) & 0xff;
    }

    expect(() =>
      decompressTiffLeafTileBytes(zstdBytes, TIFF_COMPRESSION_ZSTD, expected.length - 1),
    ).toThrow("zstd_output_limit_exceeded");
    const decodedStandard = decompressTiffLeafTileBytes(zstdBytes, TIFF_COMPRESSION_ZSTD);
    const decodedGdal = decompressTiffLeafTileBytes(
      zstdBytes,
      TIFF_COMPRESSION_ZSTD_GDAL,
      expected.length,
    );
    expect(decodedStandard.byteLength).toBe(expected.byteLength);
    expect(Array.from(decodedStandard)).toEqual(Array.from(expected));
    expect(Array.from(decodedGdal)).toEqual(Array.from(expected));
  });

  it("applies a single output budget to concatenated Zstd frames with declared sizes", () => {
    const frame = Uint8Array.from(Buffer.from("KLUv/SQKUQAAVElGRiB0aWxlCsLA59g=", "base64"));
    const frames = new Uint8Array(frame.length * 2);
    frames.set(frame);
    frames.set(frame, frame.length);
    const expected = "TIFF tile\nTIFF tile\n";

    expect(() => decompressTiffLeafTileBytes(frame, TIFF_COMPRESSION_ZSTD, 9)).toThrow(
      "zstd_output_limit_exceeded",
    );
    expect(() =>
      decompressTiffLeafTileBytes(frames, TIFF_COMPRESSION_ZSTD, expected.length - 1),
    ).toThrow("zstd_output_limit_exceeded");
    const decoded = decompressTiffLeafTileBytes(frames, TIFF_COMPRESSION_ZSTD, expected.length);
    expect(new TextDecoder().decode(decoded)).toBe(expected);
  });

  it("decodes Zstd literals with FSE-compressed Huffman weights", () => {
    const frame = Uint8Array.from(
      Buffer.from(
        "KLUv/WAAAN0DANIFCgrg6bLgGAAAABAKVoGZP/B+A2LuU8U0WYpAgnEV2BDSLNpHoVasAgMlIBAax2gPEyMGmiMyDrYG2UuthVkL1gSMA4MMZDpQabg3ZhoCInAddBWnGkHwdL4RuoEIU91ibpAZYLfLDSfTisbC4kAJb2jbqBYLwy7gXg==",
        "base64",
      ),
    );
    let state = 42;
    const expected = Uint8Array.from({ length: 256 }, () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      const index = state & 15;
      return index < 8 ? 240 : index < 12 ? 241 : 240 + index;
    });

    expect(decompressTiffLeafTileBytes(frame, TIFF_COMPRESSION_ZSTD, expected.length)).toEqual(
      expected,
    );
  });
});
