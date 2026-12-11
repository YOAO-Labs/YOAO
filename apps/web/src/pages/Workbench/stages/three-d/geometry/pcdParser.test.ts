import { describe, expect, it } from "vitest";

import {
  compressPcdLzf,
  decompressPcdLzf,
  parsePcdPositionsFast,
  PcdDecodeError,
} from "./pcdParser";

function makeBinaryPcd(points: Array<[number, number, number]>): ArrayBuffer {
  const header = [
    "# .PCD v0.7",
    "VERSION 0.7",
    "FIELDS x y z intensity",
    "SIZE 4 4 4 4",
    "TYPE F F F F",
    "COUNT 1 1 1 1",
    `WIDTH ${points.length}`,
    "HEIGHT 1",
    "VIEWPOINT 0 0 0 1 0 0 0",
    `POINTS ${points.length}`,
    "DATA binary",
    "",
  ].join("\n");
  const headerBytes = new TextEncoder().encode(header);
  const buf = new ArrayBuffer(headerBytes.byteLength + points.length * 16);
  new Uint8Array(buf, 0, headerBytes.byteLength).set(headerBytes);
  const view = new DataView(buf, headerBytes.byteLength);
  for (let i = 0; i < points.length; i += 1) {
    view.setFloat32(i * 16, points[i][0], true);
    view.setFloat32(i * 16 + 4, points[i][1], true);
    view.setFloat32(i * 16 + 8, points[i][2], true);
    view.setFloat32(i * 16 + 12, 0.5, true);
  }
  return buf;
}

function makeAsciiPcd(points: Array<[number, number, number]>): ArrayBuffer {
  const text = [
    "VERSION 0.7",
    "FIELDS x y z",
    "SIZE 4 4 4",
    "TYPE F F F",
    "COUNT 1 1 1",
    `WIDTH ${points.length}`,
    "HEIGHT 1",
    `POINTS ${points.length}`,
    "DATA ascii",
    ...points.map(([x, y, z]) => `${x} ${y} ${z}`),
    "",
  ].join("\n");
  return new TextEncoder().encode(text).buffer;
}

describe("parsePcdPositionsFast", () => {
  it("parses binary float32 PCDs with exact coordinates and strided decimation", () => {
    const buf = makeBinaryPcd([
      [1.5, -2.25, 0.5],
      [3.0, 4.0, -1.0],
      [5.5, 6.25, 2.0],
      [7.0, 8.0, 3.0],
    ]);
    const full = parsePcdPositionsFast(buf, 100);
    expect(full).not.toBeNull();
    expect(full!.totalPoints).toBe(4);
    expect(full!.renderedPoints).toBe(4);
    expect(full!.decimateStride).toBe(1);
    expect(Array.from(full!.positions)).toEqual([1.5, -2.25, 0.5, 3, 4, -1, 5.5, 6.25, 2, 7, 8, 3]);

    const decimated = parsePcdPositionsFast(buf, 2);
    expect(decimated).not.toBeNull();
    expect(decimated!.totalPoints).toBe(4);
    expect(decimated!.renderedPoints).toBe(2);
    expect(decimated!.decimateStride).toBe(2);
    expect(Array.from(decimated!.positions)).toEqual([1.5, -2.25, 0.5, 5.5, 6.25, 2]);
  });

  it("parses ascii PCDs including negative and scientific-notation floats", () => {
    const buf = makeAsciiPcd([
      [-1.25e1, 2.5e-1, 0],
      [3.5, -4.5, 1.25],
      [9, 10, -0.5],
    ]);
    const res = parsePcdPositionsFast(buf, 10);
    expect(res).not.toBeNull();
    expect(res!.renderedPoints).toBe(3);
    expect(Array.from(res!.positions)).toEqual([-12.5, 0.25, 0, 3.5, -4.5, 1.25, 9, 10, -0.5]);
    expect(res!.intensities).toBeNull();
    expect(res!.nativeRgb).toBeNull();
  });

  it("extracts intensity and packed rgb channels from binary and ascii PCDs", () => {
    const binHeader = [
      "VERSION 0.7",
      "FIELDS x y z intensity rgb",
      "SIZE 4 4 4 4 4",
      "TYPE F F F F U",
      "COUNT 1 1 1 1 1",
      "WIDTH 2",
      "HEIGHT 1",
      "POINTS 2",
      "DATA binary",
      "",
    ].join("\n");
    const headerBytes = new TextEncoder().encode(binHeader);
    const binBuf = new ArrayBuffer(headerBytes.byteLength + 2 * 20);
    new Uint8Array(binBuf, 0, headerBytes.byteLength).set(headerBytes);
    const view = new DataView(binBuf, headerBytes.byteLength);
    view.setFloat32(0, 1, true);
    view.setFloat32(4, 2, true);
    view.setFloat32(8, 3, true);
    view.setFloat32(12, 42.5, true);
    view.setUint32(16, 0x00ff8000, true);
    view.setFloat32(20, 4, true);
    view.setFloat32(24, 5, true);
    view.setFloat32(28, 6, true);
    view.setFloat32(32, 128, true);
    view.setUint32(36, 0x000040ff, true);

    const parsedBin = parsePcdPositionsFast(binBuf, 100);
    expect(parsedBin).not.toBeNull();
    expect(Array.from(parsedBin!.intensities!)).toEqual([42.5, 128]);
    expect(parsedBin!.nativeRgb![0]).toBeCloseTo(1);
    expect(parsedBin!.nativeRgb![1]).toBeCloseTo(128 / 255, 4);
    expect(parsedBin!.nativeRgb![2]).toBeCloseTo(0);
    expect(parsedBin!.nativeRgb![5]).toBeCloseTo(1);

    const asciiText = [
      "VERSION 0.7",
      "FIELDS x y z intensity rgb",
      "SIZE 4 4 4 4 4",
      "TYPE F F F F U",
      "COUNT 1 1 1 1 1",
      "WIDTH 2",
      "HEIGHT 1",
      "POINTS 2",
      "DATA ascii",
      `1 2 3 12.5 ${0x00ff0080}`,
      `4 5 6 99.0 ${0x0000ff00}`,
      "",
    ].join("\n");
    const parsedAscii = parsePcdPositionsFast(new TextEncoder().encode(asciiText).buffer, 100);
    expect(parsedAscii).not.toBeNull();
    expect(Array.from(parsedAscii!.intensities!)).toEqual([12.5, 99]);
    expect(parsedAscii!.nativeRgb![0]).toBeCloseTo(1);
    expect(parsedAscii!.nativeRgb![1]).toBeCloseTo(0);
    expect(parsedAscii!.nativeRgb![2]).toBeCloseTo(128 / 255, 4);
    expect(parsedAscii!.nativeRgb![4]).toBeCloseTo(1);
  });

  it("decodes compressed PCD fields and enforces the decoded byte budget", () => {
    const numPts = 16;
    const header = [
      "VERSION 0.7",
      "FIELDS histogram x y z intensity rgb",
      "SIZE 4 4 4 4 4 4",
      "TYPE F F F F F U",
      "COUNT 3 1 1 1 1 1",
      `WIDTH ${numPts}`,
      "HEIGHT 1",
      `POINTS ${numPts}`,
      "DATA binary_compressed",
      "",
    ].join("\n");
    const headerBytes = new TextEncoder().encode(header);

    const uncompressed = new Uint8Array(numPts * 32);
    const uView = new DataView(uncompressed.buffer);
    const xBase = numPts * 12;
    const yBase = numPts * 16;
    const zBase = numPts * 20;
    const iBase = numPts * 24;
    const rgbBase = numPts * 28;

    for (let i = 0; i < numPts; i += 1) {
      uView.setFloat32(xBase + i * 4, i * 0.25 - 10, true);
      uView.setFloat32(yBase + i * 4, (i % 16) * 0.5, true);
      uView.setFloat32(zBase + i * 4, Math.floor(i / 16) * 0.125, true);
      uView.setFloat32(iBase + i * 4, (i % 8) * 10, true);
      uView.setUint32(rgbBase + i * 4, ((i & 0xff) << 16) | 0x004080, true);
    }

    const compressed = compressPcdLzf(uncompressed);
    expect(compressed.byteLength).toBeLessThan(uncompressed.byteLength);
    expect(
      decompressPcdLzf(compressed.subarray(0, compressed.byteLength - 3), uncompressed.byteLength),
    ).toBeNull();

    const fullBuf = new ArrayBuffer(headerBytes.byteLength + 8 + compressed.byteLength);
    const fullBytes = new Uint8Array(fullBuf);
    fullBytes.set(headerBytes, 0);
    const sizeView = new DataView(fullBuf, headerBytes.byteLength, 8);
    sizeView.setUint32(0, compressed.byteLength, true);
    sizeView.setUint32(4, uncompressed.byteLength, true);
    fullBytes.set(compressed, headerBytes.byteLength + 8);

    const parsedFull = parsePcdPositionsFast(fullBuf, 1000);
    expect(parsedFull).not.toBeNull();
    expect(parsedFull!.totalPoints).toBe(numPts);
    expect(parsedFull!.renderedPoints).toBe(numPts);
    expect(parsedFull!.positions[0]).toBeCloseTo(-10);
    expect(parsedFull!.positions[(numPts - 1) * 3]).toBeCloseTo((numPts - 1) * 0.25 - 10);
    expect(parsedFull!.intensities![3]).toBeCloseTo(30);
    expect(parsedFull!.nativeRgb![3 * 3]).toBeCloseTo(3 / 255, 5);
    expect(parsedFull!.nativeRgb![3 * 3 + 1]).toBeCloseTo(0x40 / 255, 5);
    expect(parsedFull!.nativeRgb![3 * 3 + 2]).toBeCloseTo(0x80 / 255, 5);

    const parsedDecimated = parsePcdPositionsFast(fullBuf, 4, { maxDecodedBytes: 512 });
    expect(parsedDecimated).not.toBeNull();
    expect(parsedDecimated!.decimateStride).toBe(4);
    expect(parsedDecimated!.renderedPoints).toBe(4);
    expect(parsedDecimated!.positions[3]).toBeCloseTo(-9);
    expect(() => parsePcdPositionsFast(fullBuf, 4, { maxDecodedBytes: 511 })).toThrow(
      PcdDecodeError,
    );
  });
});
