import * as THREE from "three";
import { describe, expect, it } from "vitest";

import { SpatialPointGrid } from "./spatialGrid";

describe("SpatialPointGrid", () => {
  it("finds the closest point along a ray and extracts points inside an AABB", () => {
    const positions = new Float32Array([0, 0, 0, 5, 0, 0, 10, 0, 0, 20, 20, 2, -15, -15, -1]);
    const colors = new Float32Array(positions.length).fill(1);
    const grid = new SpatialPointGrid(positions, 5);

    const ray = new THREE.Ray(new THREE.Vector3(-5, 0.05, 0), new THREE.Vector3(1, 0, 0));
    const hit = grid.raycast(ray, 0.3, positions);
    expect(hit).not.toBeNull();
    expect(hit!.index).toBe(0);

    const extracted = grid.extractAabbPoints(-1, 6, -1, 1, -1, 1, positions, colors, 10);
    expect(extracted).not.toBeNull();
    expect(extracted!.count).toBe(2);
  });
});
