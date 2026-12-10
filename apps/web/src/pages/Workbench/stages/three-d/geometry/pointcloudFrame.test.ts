import { describe, expect, it } from "vitest";

import {
  computePointCloudModeColors,
  computeQuantileRange,
  decodePointCloudFrame,
} from "./pointcloudFrame";

function asciiPcd(points: Array<[number, number, number]>): ArrayBuffer {
  const text = [
    "VERSION .7",
    "FIELDS x y z",
    "SIZE 4 4 4",
    "TYPE F F F",
    "COUNT 1 1 1",
    `WIDTH ${points.length}`,
    "HEIGHT 1",
    "VIEWPOINT 0 0 0 1 0 0 0",
    `POINTS ${points.length}`,
    "DATA ascii",
    ...points.map((point) => point.join(" ")),
  ].join("\n");
  return new TextEncoder().encode(text).buffer;
}

describe("decodePointCloudFrame", () => {
  it("parses, decimates and normalizes the lidar convention outside the renderer", () => {
    const frame = decodePointCloudFrame(
      asciiPcd([
        [1, 2, 0],
        [2, 3, 1],
        [3, 4, 2],
        [4, 5, 3],
      ]),
      "y_forward",
      2,
    );

    expect(frame.totalPoints).toBe(4);
    expect(frame.renderedPoints).toBe(2);
    expect(frame.decimateStride).toBe(2);
    expect(Array.from(frame.positions)).toEqual([2, -1, 0, 4, -3, 2]);
    expect(frame.heightColors).toHaveLength(6);
    expect(frame.viewRadius).toBeGreaterThanOrEqual(5);
    expect(frame.groundZ).toBeGreaterThanOrEqual(0);
    expect(frame.zMin).toBe(0);
    expect(frame.zMax).toBe(2);
  });

  it("clamps outlier spikes with P2-P98 quantiles and computes intensity/distance/native_rgb colors", () => {
    const values = new Float32Array(100);
    for (let i = 0; i < 99; i += 1) values[i] = i / 50;
    values[99] = 100;
    const range = computeQuantileRange((i) => values[i], values.length, 0, 100);
    expect(range.hi).toBeLessThan(10);

    const positions = new Float32Array([0, 0, 0, 3, 4, 1, 6, 8, 2]);
    const heightColors = new Float32Array(9).fill(0.5);
    const intensities = new Float32Array([10, 50, 200]);
    const nativeRgb = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    const intensityColors = computePointCloudModeColors("intensity", {
      positions,
      heightColors,
      intensities,
      nativeRgb,
    });
    expect(intensityColors).toHaveLength(9);
    expect(intensityColors![0]).not.toBe(intensityColors![6]);

    const distanceColors = computePointCloudModeColors("distance", {
      positions,
      heightColors,
      intensities: null,
      nativeRgb: null,
    });
    expect(distanceColors).toHaveLength(9);
    expect(
      computePointCloudModeColors("intensity", {
        positions,
        heightColors,
        intensities: null,
        nativeRgb: null,
      }),
    ).toBeNull();
    expect(
      computePointCloudModeColors("native_rgb", {
        positions,
        heightColors,
        intensities: null,
        nativeRgb,
      }),
    ).toBe(nativeRgb);
  });
});
