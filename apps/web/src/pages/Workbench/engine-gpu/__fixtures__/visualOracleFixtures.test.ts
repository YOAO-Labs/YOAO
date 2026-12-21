import { describe, expect, it } from "vitest";
import { normalizeRenderTargetReadbackRgba } from "../../stages/three-d/PointCloudTriViewPass";
import {
  buildBitmaskOverlapStripesFixture,
  buildClahe4kVectorMixFixture,
  buildEvenOddHoleFixture,
  buildMainAndTriView3dFixture,
  buildMulticamProjection3dFixture,
  buildThinDashedRotatedFixture,
  compute3dMulticamProjectionReference,
  compute3dTriViewSliceReference,
  createDeterministicPrng,
  evaluateEvenOddHoleCpuReference,
  fillClahe4kTileRgba,
  getVisualOracleMetadata,
  renderBitmaskOverlapCpuReference,
  VISUAL_ORACLE_COLOR_SPACE,
  VISUAL_ORACLE_DPR,
  VISUAL_ORACLE_FAULTS,
  VISUAL_ORACLE_FIXTURE_VERSION,
  VISUAL_ORACLE_NEAR_PLANE_Z,
  VISUAL_ORACLE_SCENARIO_IDS,
  VISUAL_ORACLE_SEED,
} from "./visualOracleFixtures";

describe("visualOracleFixtures", () => {
  it("exposes explicit deterministic metadata and PRNG sequence", () => {
    const meta = getVisualOracleMetadata();
    expect(meta.fixtureVersion).toBe(VISUAL_ORACLE_FIXTURE_VERSION);
    expect(meta.seed).toBe(VISUAL_ORACLE_SEED);
    expect(meta.dpr).toBe(VISUAL_ORACLE_DPR);
    expect(meta.colorSpace).toBe(VISUAL_ORACLE_COLOR_SPACE);
    expect(meta.nearPlaneZ).toBe(VISUAL_ORACLE_NEAR_PLANE_Z);
    expect(VISUAL_ORACLE_SCENARIO_IDS).toHaveLength(6);
    expect(VISUAL_ORACLE_FAULTS).toEqual(["hole", "dash", "mask-bit", "clip-3d"]);

    const a = createDeterministicPrng(VISUAL_ORACLE_SEED);
    const b = createDeterministicPrng(VISUAL_ORACLE_SEED);
    expect(Array.from({ length: 16 }, () => a())).toEqual(Array.from({ length: 16 }, () => b()));
  });

  it("evaluates even-odd hole cutout and catches hole fault injection", () => {
    const clean = buildEvenOddHoleFixture();
    const faulty = buildEvenOddHoleFixture("hole");
    const ref = evaluateEvenOddHoleCpuReference(clean);

    expect(ref.totalHoleOnlyPixels).toBeGreaterThan(25_000);
    expect(ref.totalRingFillPixels).toBeGreaterThan(90_000);
    expect(ref.holeClearSamples.length).toBeGreaterThanOrEqual(4);
    expect(clean.annotations.find((a) => a.id === "oracle-holed-poly")?.holes).toHaveLength(1);
    expect(faulty.annotations.find((a) => a.id === "oracle-holed-poly")?.holes).toBeUndefined();
  });

  it("constructs thin 1px dashed rotated shapes and mutates dash styling on dash fault", () => {
    const clean = buildThinDashedRotatedFixture();
    const faulty = buildThinDashedRotatedFixture("dash");

    expect(clean.visual.strokeWidth).toBe(1);
    expect(clean.aiBoxes.length).toBe(2);
    expect(faulty.aiBoxes.length).toBe(0);
    expect(clean.annotations.some((a) => a.occluded === true)).toBe(true);
    expect(faulty.annotations.every((a) => !a.occluded)).toBe(true);
  });

  it("renders deterministic bit-packed mask CPU oracle and diverges on mask-bit fault", () => {
    const clean = buildBitmaskOverlapStripesFixture();
    const faulty = buildBitmaskOverlapStripesFixture("mask-bit");

    const refClean = renderBitmaskOverlapCpuReference(clean);
    const refFaulty = renderBitmaskOverlapCpuReference(faulty);
    expect(refClean.length).toBe(clean.imageWidth * clean.imageHeight * 4);

    let diffPixels = 0;
    for (let i = 0; i < refClean.length; i += 4) {
      if (
        refClean[i] !== refFaulty[i] ||
        refClean[i + 1] !== refFaulty[i + 1] ||
        refClean[i + 2] !== refFaulty[i + 2] ||
        refClean[i + 3] !== refFaulty[i + 3]
      ) {
        diffPixels += 1;
      }
    }
    expect(diffPixels).toBeGreaterThan(2000);
  });

  it("generates deterministic 4K CLAHE tiles and mixed vector overlay", () => {
    const fixture = buildClahe4kVectorMixFixture();
    expect(fixture.imageWidth).toBe(3840);
    expect(fixture.imageHeight).toBe(2160);
    expect(fixture.annotations.length).toBeGreaterThanOrEqual(20);

    const tileA = new Uint8ClampedArray(64 * 64 * 4);
    const tileB = new Uint8ClampedArray(64 * 64 * 4);
    fillClahe4kTileRgba(tileA, 384, 360, 64, 64, 3840, 2160);
    fillClahe4kTileRgba(tileB, 384, 360, 64, 64, 3840, 2160);
    expect(Array.from(tileA)).toEqual(Array.from(tileB));
  });

  it("computes independent 3D pinhole projection with near-plane clipping and rejects clip-3d fault", () => {
    const clean = buildMulticamProjection3dFixture();
    const faulty = buildMulticamProjection3dFixture("clip-3d");

    const refClean = compute3dMulticamProjectionReference(clean);
    const refFaulty = compute3dMulticamProjectionReference(faulty);

    expect(refClean.nearPlaneIntersectionCount).toBeGreaterThan(0);
    expect(refClean.behindNearPlanePointCount).toBeGreaterThan(100);
    expect(refClean.visiblePoints.length).toBeGreaterThan(500);
    expect(refClean.visiblePoints.every((pt) => pt.depth >= clean.nearPlaneZ)).toBe(true);
    expect(refFaulty.nearPlaneIntersectionCount).toBe(0);
    expect(refFaulty.visiblePoints.some((pt) => pt.depth < clean.nearPlaneZ)).toBe(true);
  });

  it("computes independent 3D tri-view slice bounds and point counts", () => {
    const clean = buildMainAndTriView3dFixture();
    const faulty = buildMainAndTriView3dFixture("clip-3d");

    const refClean = compute3dTriViewSliceReference(clean);
    const refFaulty = compute3dTriViewSliceReference(faulty);

    expect(refClean.clippedPointCount).toBeGreaterThan(1500);
    expect(refClean.excludedPointCount).toBeGreaterThan(1500);
    for (const view of ["top", "side", "front"] as const) {
      const slice = refClean.views[view];
      expect(slice.projectedPointCount).toBeGreaterThan(1500);
      expect(slice.maxPxX).toBeGreaterThan(slice.minPxX);
      expect(slice.maxPxY).toBeGreaterThan(slice.minPxY);
    }
    expect(refFaulty.clippedPointCount).not.toBe(refClean.clippedPointCount);
  });

  it("normalizes aligned WebGPU and flipped WebGL2 RenderTarget readbacks", () => {
    const padded = new Uint8Array(256 + 8);
    padded.set([10, 20, 30, 255, 40, 50, 60, 255], 0);
    padded.set([70, 80, 90, 255, 100, 110, 120, 255], 256);

    const webgpuNormalized = normalizeRenderTargetReadbackRgba(padded, 2, 2, false);
    expect(Array.from(webgpuNormalized)).toEqual([
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
    ]);

    const packedBottomUp = new Uint8Array([
      70, 80, 90, 255, 100, 110, 120, 255, 10, 20, 30, 255, 40, 50, 60, 255,
    ]);
    const webgl2Normalized = normalizeRenderTargetReadbackRgba(packedBottomUp, 2, 2, true);
    expect(Array.from(webgl2Normalized)).toEqual(Array.from(webgpuNormalized));
  });
});
