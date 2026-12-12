import { describe, expect, it } from "vitest";
import { resolvePyramidCoverage } from "./imageRasterCoverage";

const partial = { visibleTiles: 4, targetCoverageRatio: 0.75 };
const complete = { visibleTiles: 4, targetCoverageRatio: 1 };

describe("image pyramid coverage without an overview", () => {
  it("recovers only until the actual viewport is covered", () => {
    expect(resolvePyramidCoverage(false, partial)).toEqual({
      hasPixels: false,
      needsRecovery: true,
    });
    expect(resolvePyramidCoverage(false, complete)).toEqual({
      hasPixels: true,
      needsRecovery: false,
    });
  });

  it("does not count an empty viewport as loaded", () => {
    expect(resolvePyramidCoverage(false, { visibleTiles: 0, targetCoverageRatio: 1 })).toEqual({
      hasPixels: false,
      needsRecovery: false,
    });
  });

  it("keeps an overview usable while visible detail is recovered", () => {
    expect(resolvePyramidCoverage(true, partial)).toEqual({ hasPixels: true, needsRecovery: true });
  });
});
