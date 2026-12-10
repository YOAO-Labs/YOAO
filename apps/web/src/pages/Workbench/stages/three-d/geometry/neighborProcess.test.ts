import { describe, expect, it } from "vitest";
import * as THREE from "three";

import { processNeighborFramesSync } from "./neighborProcess";

describe("neighborProcess", () => {
  it("culls dynamic points inside boxes and reports culledTotal", () => {
    const identity = new THREE.Matrix4().elements.slice();
    const res = processNeighborFramesSync({
      mode: "cull",
      frames: [
        {
          positions: new Float32Array([0, 0, 0, 10, 10, 0]),
          matrixElements: identity,
          dir: "past",
          distance: 1,
          neighborBoxes: [],
        },
      ],
      boxes: [{ center: [0, 0, 0], size: [2, 2, 2], rotation: [0, 0, 0] }],
      currentBoxesByTrack: [],
    });
    expect(res.culledTotal).toBe(1);
    expect(res.frames[0].positions.length).toBe(3);
    expect(res.frames[0].useIdentityMatrix).toBe(false);
  });

  it("aligns tracked dynamic points to current frame boxes and outputs identity matrix flag", () => {
    const identity = new THREE.Matrix4().elements.slice();
    const res = processNeighborFramesSync({
      mode: "align",
      frames: [
        {
          positions: new Float32Array([0, 0, 0, 20, 20, 0]),
          matrixElements: identity,
          dir: "future",
          distance: 1,
          neighborBoxes: [
            { trackId: "t1", center: [0, 0, 0], size: [2, 2, 2], rotation: [0, 0, 0] },
          ],
        },
      ],
      boxes: [],
      currentBoxesByTrack: [["t1", { center: [5, 0, 0], size: [2, 2, 2], rotation: [0, 0, 0] }]],
    });
    expect(res.movedTotal).toBe(1);
    expect(res.frames[0].useIdentityMatrix).toBe(true);
    expect(res.frames[0].positions[0]).toBeCloseTo(5, 4);
  });
});
