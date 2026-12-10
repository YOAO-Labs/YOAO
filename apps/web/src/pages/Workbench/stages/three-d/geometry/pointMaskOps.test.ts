import { describe, expect, it } from "vitest";

import { euclideanRegionGrow, resolvePointMaskDrawConflict } from "./pointMaskOps";

describe("pointMaskOps", () => {
  it("protects other masks in unlabeled_only mode and transfers points in overwrite mode", () => {
    const other = [{ id: "m2", indices: [2, 3, 4], editable: true }];

    const protectedResult = resolvePointMaskDrawConflict({
      pickedIndices: [1, 2, 3, 5],
      targetMaskId: "m1",
      targetIndices: [0],
      otherMasks: other,
      mode: "unlabeled_only",
      subtract: false,
    });
    expect(protectedResult.nextTargetIndices).toEqual([0, 1, 5]);
    expect(protectedResult.updatedOtherMasks).toEqual([]);

    const overwriteResult = resolvePointMaskDrawConflict({
      pickedIndices: [1, 2, 3, 5],
      targetMaskId: "m1",
      targetIndices: [0],
      otherMasks: other,
      mode: "overwrite",
      subtract: false,
    });
    expect(overwriteResult.nextTargetIndices).toEqual([0, 1, 2, 3, 5]);
    expect(overwriteResult.updatedOtherMasks).toEqual([{ id: "m2", nextIndices: [4] }]);

    const overlayResult = resolvePointMaskDrawConflict({
      pickedIndices: [2, 5],
      targetMaskId: "m1",
      targetIndices: [0],
      otherMasks: other,
      mode: "overlay",
      subtract: false,
    });
    expect(overlayResult.nextTargetIndices).toEqual([0, 2, 5]);
    expect(overlayResult.updatedOtherMasks).toEqual([]);
  });

  it("never overwrites locked masks and supports subtract mode", () => {
    const lockedOther = [{ id: "locked", indices: [2, 3], editable: false }];
    const res = resolvePointMaskDrawConflict({
      pickedIndices: [1, 2, 3],
      targetMaskId: "m1",
      targetIndices: [0],
      otherMasks: lockedOther,
      mode: "overwrite",
      subtract: false,
    });
    expect(res.nextTargetIndices).toEqual([0, 1]);
    expect(res.updatedOtherMasks).toEqual([]);

    const sub = resolvePointMaskDrawConflict({
      pickedIndices: [1, 2],
      targetMaskId: "m1",
      targetIndices: [0, 1, 2, 3],
      otherMasks: [],
      mode: "unlabeled_only",
      subtract: true,
    });
    expect(sub.nextTargetIndices).toEqual([0, 3]);
  });

  it("grows connected Euclidean clusters while excluding distant and ground points", () => {
    const positions = new Float32Array([
      0, 0, 1.0, 0.3, 0, 1.0, 0.6, 0, 1.1, 0.3, 0, 0.05, 5.0, 5.0, 1.0,
    ]);
    const grown = euclideanRegionGrow(positions, 0, null, {
      radiusM: 0.45,
      minZ: 0.3,
      pointIndexStride: 2,
    });
    expect(grown).toEqual([0, 2, 4]);
  });
});
