import { describe, expect, it } from "vitest";
import {
  buildManifestFromTiffPyramid,
  parseTiledTiffHeader,
  unpackTiffRawTileToRgba,
  type HttpRangeReader,
} from "./clientTiffRangeParser";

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
});
