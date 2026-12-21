import { describe, expect, it } from "vitest";
import { decodePointCloudFrame } from "./pointcloudFrame";
import { PointCloudFormatDecodeError } from "./pointcloudDecoders";
import type { LidarAxisConvention } from "./axisConvention";

const DEFAULT_LIDAR_AXIS_CONVENTION: LidarAxisConvention = "iso_8855";

function makeBinaryPly(): ArrayBuffer {
  const header = [
    "ply",
    "format binary_little_endian 1.0",
    "element vertex 2",
    "property float x",
    "property float y",
    "property float z",
    "property float intensity",
    "property uchar red",
    "property uchar green",
    "property uchar blue",
    "end_header\n",
  ].join("\n");
  const headerBytes = new TextEncoder().encode(header);
  const stride = 4 * 4 + 3;
  const buf = new ArrayBuffer(headerBytes.byteLength + 2 * stride);
  new Uint8Array(buf).set(headerBytes, 0);
  const view = new DataView(buf, headerBytes.byteLength);
  view.setFloat32(0, 1, true);
  view.setFloat32(4, 2, true);
  view.setFloat32(8, 3, true);
  view.setFloat32(12, 0.5, true);
  view.setUint8(16, 255);
  view.setUint8(17, 0);
  view.setUint8(18, 128);
  view.setFloat32(stride, 4, true);
  view.setFloat32(stride + 4, 5, true);
  view.setFloat32(stride + 8, 6, true);
  view.setFloat32(stride + 12, 1.0, true);
  view.setUint8(stride + 16, 0);
  view.setUint8(stride + 17, 255);
  view.setUint8(stride + 18, 0);
  return buf;
}

function makeLas12(compressed = false): ArrayBuffer {
  const pointOffset = 227;
  const recordLen = 26;
  const buf = new ArrayBuffer(pointOffset + 2 * recordLen);
  const view = new DataView(buf);
  const magic = "LASF";
  for (let i = 0; i < 4; i++) view.setUint8(i, magic.charCodeAt(i));
  view.setUint8(24, 1);
  view.setUint8(25, 2);
  view.setUint32(96, pointOffset, true);
  view.setUint8(104, compressed ? 2 | 0x80 : 2);
  view.setUint16(105, recordLen, true);
  view.setUint32(107, 2, true);
  view.setFloat64(131, 0.01, true);
  view.setFloat64(139, 0.01, true);
  view.setFloat64(147, 0.01, true);
  view.setFloat64(155, 10, true);
  view.setFloat64(163, 20, true);
  view.setFloat64(171, 30, true);

  view.setInt32(pointOffset, 100, true);
  view.setInt32(pointOffset + 4, 200, true);
  view.setInt32(pointOffset + 8, 300, true);
  view.setUint16(pointOffset + 12, 400, true);
  view.setUint16(pointOffset + 20, 65535, true);
  view.setUint16(pointOffset + 22, 0, true);
  view.setUint16(pointOffset + 24, 0, true);

  const p1 = pointOffset + recordLen;
  view.setInt32(p1, 0, true);
  view.setInt32(p1 + 4, 0, true);
  view.setInt32(p1 + 8, 0, true);
  view.setUint16(p1 + 12, 800, true);
  view.setUint16(p1 + 20, 0, true);
  view.setUint16(p1 + 22, 65535, true);
  view.setUint16(p1 + 24, 0, true);

  return buf;
}

describe("Slice 2D: Multi-format 3D point cloud decoders", () => {
  it("decodes binary PLY with coordinates, intensity, and RGB", () => {
    const frame = decodePointCloudFrame(
      makeBinaryPly(),
      DEFAULT_LIDAR_AXIS_CONVENTION,
      100_000,
      "ply",
    );
    expect(frame.totalPoints).toBe(2);
    expect(frame.renderedPoints).toBe(2);
    expect(frame.intensities?.[0]).toBeCloseTo(0.5);
    expect(frame.nativeRgb?.[0]).toBeCloseTo(1.0);
    expect(frame.nativeRgb?.[4]).toBeCloseTo(1.0);
  });

  it("decodes ASCII PLY including decimated payloads without false truncation errors", () => {
    const rows = Array.from({ length: 10 }, (_, idx) => `${idx}.0 ${idx + 1}.0 ${idx + 2}.0`);
    const ascii = new TextEncoder().encode(
      [
        "ply",
        "format ascii 1.0",
        "element vertex 10",
        "property float x",
        "property float y",
        "property float z",
        "end_header",
        ...rows,
      ].join("\n"),
    );
    const frame = decodePointCloudFrame(ascii.buffer, DEFAULT_LIDAR_AXIS_CONVENTION, 5, "ply");
    expect(frame.totalPoints).toBe(10);
    expect(frame.renderedPoints).toBe(5);
    expect(frame.decimateStride).toBe(2);

    const truncated = new TextEncoder().encode(
      [
        "ply",
        "format ascii 1.0",
        "element vertex 10",
        "property float x",
        "property float y",
        "property float z",
        "end_header",
        ...rows.slice(0, 9),
      ].join("\n"),
    );
    expect(() =>
      decodePointCloudFrame(truncated.buffer, DEFAULT_LIDAR_AXIS_CONVENTION, 5, "ply"),
    ).toThrow(PointCloudFormatDecodeError);
  });

  it("decodes BIN with explicit xyzi_f32 layout and rejects missing layout", () => {
    const buf = new ArrayBuffer(32);
    const view = new DataView(buf);
    view.setFloat32(0, 1.5, true);
    view.setFloat32(4, 2.5, true);
    view.setFloat32(8, 3.5, true);
    view.setFloat32(12, 0.8, true);
    view.setFloat32(16, 4.5, true);
    view.setFloat32(20, 5.5, true);
    view.setFloat32(24, 6.5, true);
    view.setFloat32(28, 0.2, true);

    expect(() =>
      decodePointCloudFrame(buf, DEFAULT_LIDAR_AXIS_CONVENTION, 100_000, "bin", null),
    ).toThrow(PointCloudFormatDecodeError);

    const frame = decodePointCloudFrame(
      buf,
      DEFAULT_LIDAR_AXIS_CONVENTION,
      100_000,
      "bin",
      "xyzi_f32",
    );
    expect(frame.totalPoints).toBe(2);
    expect(frame.intensities?.[0]).toBeCloseTo(0.8);
    expect(frame.intensities?.[1]).toBeCloseTo(0.2);
  });

  it("decodes uncompressed LAS 1.2 with scale/offset/RGB and explicitly rejects LAZ without codec", () => {
    const frame = decodePointCloudFrame(
      makeLas12(false),
      DEFAULT_LIDAR_AXIS_CONVENTION,
      100_000,
      "las",
    );
    expect(frame.totalPoints).toBe(2);
    expect(frame.intensities?.[0]).toBe(400);
    expect(frame.nativeRgb?.[0]).toBeCloseTo(1.0);
    expect(frame.nativeRgb?.[4]).toBeCloseTo(1.0);

    expect(() =>
      decodePointCloudFrame(makeLas12(true), DEFAULT_LIDAR_AXIS_CONVENTION, 100_000, "las"),
    ).toThrow(PointCloudFormatDecodeError);
    expect(() =>
      decodePointCloudFrame(makeLas12(true), DEFAULT_LIDAR_AXIS_CONVENTION, 100_000, "laz"),
    ).toThrow(PointCloudFormatDecodeError);
  });
});
