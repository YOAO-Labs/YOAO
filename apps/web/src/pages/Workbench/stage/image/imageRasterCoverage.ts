import type { ImageTileResourceSnapshot } from "../imageTileScheduler";

export function resolvePyramidCoverage(
  hasOverview: boolean,
  tiles: Pick<ImageTileResourceSnapshot, "visibleTiles" | "targetCoverageRatio"> | null,
) {
  if (!tiles) return { hasPixels: hasOverview, needsRecovery: !hasOverview };
  const hasTarget = tiles.visibleTiles > 0;
  const targetReady = hasTarget && tiles.targetCoverageRatio === 1;
  return {
    hasPixels: hasOverview || targetReady,
    needsRecovery: hasTarget && !targetReady,
  };
}
