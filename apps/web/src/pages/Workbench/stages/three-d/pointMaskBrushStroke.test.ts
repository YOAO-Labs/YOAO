import { describe, expect, it, vi } from "vitest";

import type { PointMaskSelection } from "./PointCloudScene";
import { PointMaskBrushStroke } from "./pointMaskBrushStroke";

const selection = (pointIndices: number[]): PointMaskSelection => ({
  pointIndices,
  decimateStride: 2,
  sourcePointCount: 50,
});

describe("point-mask brush stroke", () => {
  it("waits for queued samples at stroke end and applies their union", async () => {
    let resolveFirst: (result: PointMaskSelection) => void = () => undefined;
    const first = new Promise<PointMaskSelection>((resolve) => {
      resolveFirst = resolve;
    });
    const preview = vi.fn();
    const stroke = new PointMaskBrushStroke({
      subtract: true,
      initialIndices: [2, 4, 8, 10],
      sample: (x) => (x === 0 ? first : Promise.resolve(selection([4, 8]))),
      onPreview: preview,
    });
    stroke.append(0, 0);
    stroke.append(10, 0);
    const result = stroke.finish();
    resolveFirst(selection([2, 4]));
    await expect(result).resolves.toEqual(selection([2, 4, 8]));
    expect(preview.mock.calls).toEqual([[[8, 10]], [[10]]]);
  });

  it("restores the saved highlight and ignores a pending sample when cancelled after release", async () => {
    let resolveReadback: (result: PointMaskSelection) => void = () => undefined;
    const readback = new Promise<PointMaskSelection>((resolve) => {
      resolveReadback = resolve;
    });
    const sample = vi
      .fn()
      .mockResolvedValueOnce(selection([2]))
      .mockReturnValueOnce(readback);
    const preview = vi.fn();
    const stroke = new PointMaskBrushStroke({
      subtract: false,
      initialIndices: [0],
      sample,
      onPreview: preview,
    });
    stroke.append(0, 0);
    stroke.append(10, 0);
    const result = stroke.finish();
    await vi.waitFor(() => expect(sample).toHaveBeenCalledTimes(2));
    stroke.cancel();
    resolveReadback(selection([8]));
    await expect(result).resolves.toBeNull();
    expect(preview.mock.calls).toEqual([[[0, 2]], [[0]]]);
  });
});
