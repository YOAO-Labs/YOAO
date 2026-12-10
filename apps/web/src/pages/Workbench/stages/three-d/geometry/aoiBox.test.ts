import { describe, expect, it } from "vitest";
import * as THREE from "three";

import {
  aoiBoxClipPlanes,
  createAoiBoxAroundSelection,
  createInitialAoiBox,
  isPointInsideAoi,
} from "./aoiBox";

describe("aoiBox", () => {
  it("builds 6 clipping planes and tests point membership cleanly", () => {
    const aoi = createInitialAoiBox([10, -4, 1], [8, 6, 4]);
    const planes = aoiBoxClipPlanes(aoi);
    expect(planes).toHaveLength(6);

    const inside = new THREE.Vector3(12, -2, 2);
    const outside = new THREE.Vector3(16, -2, 2);
    expect(planes.every((p) => p.distanceToPoint(inside) >= 0)).toBe(true);
    expect(planes.every((p) => p.distanceToPoint(outside) >= 0)).toBe(false);
    expect(isPointInsideAoi(inside.x, inside.y, inside.z, aoi)).toBe(true);
    expect(isPointInsideAoi(outside.x, outside.y, outside.z, aoi)).toBe(false);
  });

  it("pads around selected cuboid and disables clipping when hideSurroundings is false", () => {
    const aoi = createAoiBoxAroundSelection({ center: [1, 2, 3], size: [4, 2, 1.5] }, 3);
    expect(aoi.center).toEqual([1, 2, 3]);
    expect(aoi.size).toEqual([10, 8, 4.5]);

    const nonClipping = { ...aoi, hideSurroundings: false };
    expect(aoiBoxClipPlanes(nonClipping)).toHaveLength(0);
    expect(isPointInsideAoi(100, 100, 100, nonClipping)).toBe(true);
  });
});
