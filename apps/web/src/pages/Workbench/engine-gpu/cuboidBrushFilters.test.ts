import { expect, it } from "vitest";

import { selectPointMaskInScreenDiscCpu } from "./cuboidFitCompute";
import type { Brush3dComputeQuery } from "./cuboidFitCompute";

it("keeps only points passing the screen disc, elevation, AOI, and depth gate", () => {
  const query: Brush3dComputeQuery = {
    discCenterNdc: [0, 0],
    discRadiusNdc: [0.8, 0.25],
    viewProjMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    cameraPosition: [0, 0, 0],
    pointIndexStride: 3,
    filter: {
      hideGround: true,
      groundFloorZ: 0.5,
      zSliceEnabled: true,
      zMin: 1.5,
      zMax: 0,
      aoiBox: {
        active: true,
        hideSurroundings: true,
        keepOutline: true,
        center: [0, 0, 1],
        size: [1, 2, 4],
      },
      depthGate: { enabled: true, minDepthM: 1.2, maxDepthM: 0.3 },
    },
  };
  const points = {
    belowGround: [0, 0, 0.4],
    insideAllFilters: [0.1, 0.1, 1],
    outsideAoi: [0.65, 0, 0.8],
    outsideDisc: [0, 0.5, 0.8],
    aboveSlice: [0, 0, 1.7],
    beyondDepthGate: [0, 0, 1.4],
    insideAllFiltersWithOffset: [0.4, 0, 1.11],
  };
  const positions = new Float32Array(Object.values(points).flat());
  expect(selectPointMaskInScreenDiscCpu(positions, query).pointIndices).toEqual([3, 18]);
});
