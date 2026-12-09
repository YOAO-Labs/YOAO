import { describe, expect, it } from "vitest";

import { parsePcdPositionsFast } from "./pcdParser";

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
  });
});
